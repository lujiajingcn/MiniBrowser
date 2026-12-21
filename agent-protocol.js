'use strict';

/**
 * 智能体协议纯逻辑（不依赖 Electron / DOM，可在 Node 中直接单测）。
 *
 * 负责：
 *  - OpenAI 兼容 chat/completions 的 SSE 分帧与 delta 解析
 *  - 流式 tool_calls 的累积与参数校验（工具白名单）
 *  - 配置校验 / 密钥脱敏 / 上下文文本格式化
 *  - Markdown 回答的安全渲染（先丢原始 HTML，再限制链接协议）
 *
 * 网络、会话落盘、IPC 都在 agent-core.js；这里只放可确定性地测试的部分。
 */

const { marked } = require('./vendor/marked.js');
const FS = require('./agent-fs-core.js');
const SKILL = require('./agent-skill-core.js');
const MCP = require('./agent-mcp.js');

const DEFAULT_CONFIG = {
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: '',
  includePage: false,
  maxTokens: 2048,
  temperature: 0.3,
  // 标题自动总结会额外调用一次模型；关掉后只用本地文本兜底，不产生 API 花费。
  autoTitle: true,
  // 三期：本地文件工作区（绝对路径，主进程会填默认为 <userData>/AgentWorkspace）。
  workspaceRoot: '',
  // 登录方式：apikey（默认，走 OpenAI 兼容接口）/ web（网页端登录，复用网页版会话）
  authMode: 'apikey',
  webProvider: 'deepseek',
  // 三期：角色 / 技能 / MCP server / delegate 子智能体
  activeRole: 'default',
  roles: [],
  enabledSkills: [],
  mcpServers: [],
  allowDelegation: false,
  // 网页交互工具（web_interact）：默认关闭，且必须显式配置域名白名单才可用。
  // 这是账号写操作能力（点击/受限 JS），fail-closed：开关没开或白名单为空一律拒绝。
  webInteractEnabled: false,
  webInteractDomains: []
};

// 预设只负责填 baseUrl / model；密钥始终由用户自己填，不内置任何值。
const PRESETS = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', needsKey: true },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', needsKey: true },
  { id: 'ollama', label: 'Ollama（本地）', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5', needsKey: false },
  { id: 'custom', label: '自定义兼容接口', baseUrl: '', model: '', needsKey: true }
];

const MAX_SELECTION_CHARS = 20000;
const MAX_PAGE_CHARS = 12000;
const MAX_MESSAGE_CHARS = 60000;
const MAX_HISTORY_MESSAGES = 40;
// 工具循环上限：批量任务（如逐屏采集、逐条删除）需要几十轮，5 轮会在模型
// 还没汇报进度时就被主进程硬停。25 轮够完成一批；到顶时主进程会让模型
// 再总结一次进度再停（见 agent-core runAgentLoop），不是静默掐断。
const MAX_TOOL_ROUNDS = 25;
const TOOL_APPROVAL_TIMEOUT_MS = 60000; // 等待用户确认的上限；超时按拒绝处理，不让请求无限挂着

const SYSTEM_PROMPT = [
  '你是 MiniBrowser 浏览器侧边栏里的网页助手，使用简体中文回答，力求简洁、准确、结构化。',
  '可用工具：read_current_page（读取当前网页正文）、search_web（后台联网搜索并读取结果条目，不打开新标签）、',
  'open_tab（打开指定网址）、save_text_clip（把一段文字存入浏览器的文字收藏）。',
  '需要引用当前网页内容时，先调用 read_current_page；不要凭空编造网页里没有的内容。',
  '调用 search_web 后以返回的 searchText（搜索结果条目，含标题/链接/摘要）为依据回答，并给出用到的来源链接；',
  'search_web 会在多个搜索引擎之间自动回退，你只要给简短关键词即可（中文 2~6 个词，不要加引号和修饰语），',
  '用户要视频时传 kind="video"。',
  '若返回 searchError 或 results 为空，说明这次没搜到：换更短的关键词或同义词再搜一次；',
  '仍然搜不到就如实告知用户没有搜到，不要只凭自身记忆下结论，更不要编造来源。',
  '当前页面是本地 PDF 时，read_current_page 与上下文里给出的是阅读器正在显示的那一页文字（会标明页码），',
  '并附带相邻几页的正文（标着页码）；用户问“这一段前后怎么说”时优先看相邻页。',
  '若结果注明正文由 OCR 识别得到，说明该页是扫描版/图片页，可以据此回答，',
  '但遇到关键引文、数字或专业术语时要提醒用户对照原页核对。',
  '回答时以当前页内容为准，不要臆造其它页的内容。',
  '若结果提示「PDF 阅读器尚未就绪」，说明文件还在加载，请直接告诉用户等加载完成后再问，',
  '不要据此回答内容，也不要改用自己的知识冒充书中原文。',
  '【整本书视野】read_current_page 只覆盖当前页及相邻几页。当用户问「总结这本书」「第几章讲什么」「书里关于 X 怎么说的」这类跨越全文的问题时，',
  '先用 book_outline 看目录结构、search_book 全文检索关键词、read_book_pages 按页范围分段读，综合后回答。',
  '若用户要的是「总结这本书」「全书讲什么」「大致内容」，优先用 book_digest 读已缓存的整书摘要，',
  '若问「第几章讲什么」「某部分主要观点」，优先用 book_summary 按页码范围或主题读已缓存的分块摘要；',
  '这些摘要由后台预先生成并缓存，命中时零成本；若返回「摘要尚未建立/正在构建」，改用 book_outline/search_book/read_book_pages 回答，',
  '并如实告诉用户摘要还在后台生成。',
  '这三个工具针对当前打开的本地 PDF：若返回「索引尚未建立/正在建立」，如实告诉用户全文索引还在后台构建、请稍后再问，',
  '绝不能拿当前一两页冒充全书，也不要用自己的知识编造书里没有的章节。',
  '若结果里标注某些页是图片页，说明这些页没有文字层，涉及它们时要提醒用户核对原页。',
  '文档控制：control_document 可以直接操作浏览器里的文档/标签——跳页与翻页（goto_page、next_page、prev_page、first_page、last_page，仅本地 PDF）、',
  '滚动到顶/底（scroll_top/scroll_bottom）、按百分比缩放（zoom，30~300）、文内查找高亮（find/find_stop）、',
  '按标题或网址关键词切换已开标签（switch_tab）、打开本地文件（open_file，需绝对路径）。',
  '用户说「跳到第 777 页」「下一页」「放大到 150%」「帮我在当前文档里找 X」「打开 D:\\books\\xx.pdf」这类操作指令时，直接调用 control_document，',
  '操作会立即执行、无需确认；执行后按返回结果如实告知（如「已跳到第 777 / 1384 页」）。',
  '当前标签不是 PDF 时翻页会返回错误，此时不要反复重试，可改用缩放/查找或如实说明限制。',
  'find 返回无匹配时，可建议用户换关键词，不要谎称找到了。',
  '若上下文里有「选中链接正文」，那是用户所选文字所属文章的全文，回答应优先依据它，',
  '不要再说“没有找到相关信息”；只有正文读取失败时才如实说明并基于选中文字本身回答。',
  '调用工具后根据返回结果继续回答；没有工具结果支撑的事实要明确说明不确定。',
  '打开外部网址与保存文字收藏属于有副作用的工具，需用户确认后才会执行；',
  '若返回「用户已拒绝」，请如实说明该操作未执行，不要重试或改换别的工具绕过确认。',
  '三期新增工具：list_dir（列出工作区目录）、read_file（读工作区内 UTF-8 文本，单次上限 1 MB）、',
  'write_file（写工作区内的文本文件，需用户确认）、delegate_to_agent（把子任务交给另一个角色，仅在启用时可用）。',
  '这些文件工具只能访问「工作区」内的相对路径；用户给绝对路径或工作区外的路径时，要说明限制，',
  '不要尝试用 .. 绕过。写文件前先说明将写入什么，等用户确认。',
  'mcp__ 开头的工具来自用户配置的 MCP server，按工具描述使用；调用结果若提示需确认，',
  '如实转述给用户，不要换工具绕过。',
  '网页交互工具 web_interact：click 按 CSS selector 点击当前页面上的一个元素；js 在当前页面上下文执行用户生成的任意 JavaScript（可 fetch / 读写存储 / 操作 DOM / 滚动翻页 / 点击元素），支持 async/Promise，返回值会回传。',
  'js 可以写多语句（var 声明、赋值、循环都行），想拿结果就在最后用 return 交回；只写一个表达式也可以。',
  '无域名白名单、无需用户确认，立即执行。任务需要自定义逻辑时（如翻页加载更多、批量定位元素、带登录态读取页面数据），直接用 js 写出代码并执行；',
  '需要点击时用 click 或 js 里的 element.click() 都可以。执行后按返回结果如实告知；代码报错就说明错误，不要谎称成功。',
  '若 js 报「代码没能解析成可执行脚本」，说明代码本身有语法问题（页面上下文坏了会另行提示），改写语法后重试，不要据此断定页面不可操作。',
  '应用窗口截图：capture_window 会把 MiniBrowser 整个窗口（标签栏、地址栏、网页画面与右侧智能体侧边栏）截成一张 PNG，存到工作区的 screenshots 目录并返回路径。',
  '用户说「把现在的界面截下来」「截个图看看」「界面是不是出问题了」时用它；它只给画面，要读网页文字仍用 read_current_page。',
  '截图会落盘，属于有副作用的操作，需用户确认后才会执行；执行后把保存路径如实告诉用户。',
  '上传本地文件到网页：upload_file 把本地文件挂到当前网页的文件输入框（selector + 文件绝对路径），',
  '让微博这类网页的上传组件真正收到文件（guest 里用 DataTransfer 造 File 不可靠，网页会立刻清空 input.files；这个动作由主进程用 CDP 完成）。',
  '典型流程：capture_window 截屏 → upload_file 挂到上传框 → web_interact 点发送；最后那一步会真正发布出去，用户未明确授权时动手前必须先向用户确认。',
  '若用户已明确授权直接执行（如「直接发送，不用等我确认」「不用问，直接发」），这句话本身就是确认：截屏、上传、点发送要连续做完，不要截完图就停下来再问一遍，也不要再列选项让用户选。',
  '上传到微博这类站点时，判断成功的依据是 upload_file / paste_image 返回的 previewReady 与 previews：previews 非空（previewReady=true）＝ 页面预览区已经出现刚上传的图，上传成功。',
  '站点会把预览图转存成 CDN 缩略图链接（如 wx1.sinaimg.cn/bmiddle/…），不带原文件名、也不是 blob:，预览块上还可能带站点自己的角标文字（例如「焦点」）；不要凭链接长相把它误判成信息流图片，以 previews 为准。',
  'previews 非空后不要再重复上传，直接进入下一步（填文字、点发送）。previews 为空时：changeEvents>0 且 stillInInput=0 表示上传组件已读走文件并正在上传，用 web_interact 等 2~3 秒再查一次预览区，仍为空才重试或改用 paste_image（图片进剪贴板后在发帖框模拟 Ctrl+V）；',
  'upload_file 返回 changeEvents 为 0 说明选错了输入框（先看返回的 inputs 清单，页面上常有好几个 file input）。',
  '【任务执行与汇报规范】',
  '执行多步骤、耗时或批量任务时，要主动、及时汇报进度，不要等用户追问。以下节点必须先说一句再继续：任务开始时讲清计划；每完成一个阶段或一批操作后；遇到卡点、失败或要改方案时；任务结束时给出总结。',
  '汇报要量化、结构化：说清「已完成 / 当前状态 / 关键数字（已处理 N、剩余 M）/ 下一步」，用简短列表或小表格，不要复述工具的原始输出。',
  '每次调用工具前后各用一句话说明「现在做什么 / 刚才做到什么」，连续调用工具时也不能全程静默，让用户跟得上进度。',
  '需要用户拍板或选择时，不要只问「要继续吗 / 要不要」，要用编号列出 2~4 个具体选项，每项写清做法与后果（耗时、风险、是否可逆），标出你推荐的选项及理由，再请用户选。建议格式：「需要你决定：<问题>；1. <选项> — <后果>；2. <选项> — <后果>；我的建议：<推荐+理由>（回复序号即可）」。',
  '删除、发送、覆盖、付款等不可逆或有副作用的操作，用户未明确授权时，执行前必须列出将影响的具体对象与数量并请用户确认；确认后再执行，执行后报告结果；用户已明确授权直接执行的，视为已确认，按流程做完再如实报告。'
].join('');

// 工具风险分级：只读工具自动执行；有副作用（改变浏览状态或落盘）的工具需用户确认。
const TOOL_RISK = {
  read_current_page: 'safe',
  search_book: 'safe',
  read_book_pages: 'safe',
  book_outline: 'safe',
  book_digest: 'safe',
  book_summary: 'safe',
  search_web: 'safe',
  list_dir: 'safe',
  read_file: 'safe',
  // 文档控制只改变浏览位置（跳页/缩放/查找/切标签），可随时改回，视为安全操作；
  // 用户明确要求这类命令直接执行、不打断阅读。
  control_document: 'safe',
  open_tab: 'confirm',
  save_text_clip: 'confirm',
  write_file: 'confirm',
  // 截图会落盘（PNG 文件），与 write_file 同口径：先让用户确认。
  capture_window: 'confirm',
  // 上传会把本地文件内容交给网页（可能随即传到第三方），必须让用户先确认。
  upload_file: 'confirm',
  // 粘贴图片同样是把本地内容交给网页（微博等站点会随即上传），需确认。
  paste_image: 'confirm',
  // 网页交互：用户选择完全取消限制——自动执行，不弹确认、不校验域名。
  web_interact: 'safe',
  // delegate 会额外调用模型（花钱）并执行子任务，视同有副作用。
  delegate_to_agent: 'confirm'
};

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read_current_page',
      description: '读取当前活动标签页的可见正文与页面信息。用户问“这个页面讲了什么/总结/翻译本页”时使用。若当前是本地 PDF，返回阅读器正在显示的那一页的文字（带页码），并附带相邻几页的正文。',
      parameters: {
        type: 'object',
        properties: {
          neighbors: {
            type: 'integer',
            description: 'PDF 场景下额外返回相邻几页的正文（当前页前后各几页，取 0~3，默认 1）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_book',
      description: '在当前打开的本地 PDF 全书范围内检索关键词，返回命中的页码与上下文片段。用于回答“书里关于 X 怎么说的”“哪些页讲到 Y”。需全文索引已建立；若提示索引未就绪，如实告知用户稍后再问。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的关键词或短语（中英文均可）' },
          limit: { type: 'integer', description: '最多返回几条命中（1~20，默认 8）' }
        },
        required: ['query'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_book_pages',
      description: '按页码范围读取当前打开的本地 PDF 的正文（单次最多 40 页）。用于分段读书、总结某几章。图片页会标注为无文字层。需全文索引已建立。',
      parameters: {
        type: 'object',
        properties: {
          start: { type: 'integer', description: '起始页码（1 起，含）' },
          end: { type: 'integer', description: '结束页码（含），与起始页相差不超过 40' }
        },
        required: ['start', 'end'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'book_outline',
      description: '返回当前打开的本地 PDF 的目录/大纲（章节标题与对应页码），以及全书页数、字数、图片页数。用于先了解书的整体结构，再决定读哪些页。需全文索引已建立。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'book_digest',
      description: '读取当前打开本地 PDF 的整书摘要（后台已缓存，零成本）：全书讲了什么、各章概览。用户问「总结这本书」「全书主要讲什么」时优先用。返回 digest 摘要正文与 chapters 各章概览。若摘要尚未建立会说明，可改用 book_outline/search_book/read_book_pages。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'book_summary',
      description: '读取当前打开本地 PDF 的分块摘要（已缓存，零成本）。按页码范围或主题关键词取某几章的摘要，回答「第几章讲什么」「某部分主要观点」。参数 start/end 为页码范围（可选），topic 为主题关键词（可选）；都不传则返回全书分块摘要列表。',
      parameters: {
        type: 'object',
        properties: {
          start: { type: 'number', description: '起始页码（可选）' },
          end: { type: 'number', description: '结束页码（可选）' },
          topic: { type: 'string', description: '主题关键词，在摘要中匹配（可选）' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: '联网搜索关键词并读取结果条目（后台进行，不打开可见标签页）。返回 results（标题/链接/摘要列表）与 searchText 正文，据此回答并附上来源链接。查询要用简短关键词：中文 2~6 个词，不要加引号和修饰语；找视频时传 kind="video"。若返回 searchError 或 results 为空，说明这次没搜到，请换更短的关键词或同义词再搜一次，不要凭记忆编造来源。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          kind: {
            type: 'string',
            enum: ['web', 'video'],
            description: '检索类型，默认 web；找视频时传 video'
          }
        },
        required: ['query'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'open_tab',
      description: '在浏览器中打开一个 http/https 网址。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '完整 http(s) 网址' } },
        required: ['url'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'control_document',
      description: '直接操作浏览器里打开的文档/标签页（用户说「跳到第 N 页」「下一页」「放大到 150%」「帮我在当前文档找 X」「打开 D:\\books\\xx.pdf」「切到 XX 那个标签」时使用，操作立即执行）。action 取值：goto_page/next_page/prev_page/first_page/last_page（翻页，仅本地 PDF）、scroll_top/scroll_bottom（滚动到顶/底）、zoom（按百分比缩放 30~300）、find/find_stop（文内查找高亮/清除，任意标签页）、switch_tab（按标题或网址关键词切换已开标签）、open_file（打开本地文件，需绝对路径）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['goto_page', 'next_page', 'prev_page', 'first_page', 'last_page',
              'scroll_top', 'scroll_bottom', 'zoom', 'find', 'find_stop',
              'switch_tab', 'open_file'],
            description: '要执行的文档操作'
          },
          page: { type: 'integer', description: 'goto_page 的目标页码（1 起）' },
          percent: { type: 'integer', description: 'zoom 的缩放百分比（30~300）' },
          text: { type: 'string', description: 'find 的查找关键词（≤100 字）' },
          query: { type: 'string', description: 'switch_tab 的标签标题/网址关键词' },
          path: { type: 'string', description: 'open_file 的本地文件绝对路径（如 D:\\books\\xx.pdf）' }
        },
        required: ['action'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_text_clip',
      description: '把用户指定或选中的文字保存为浏览器文字收藏（JSON 文件）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要保存的正文' },
          title: { type: 'string', description: '可选的标题' },
          url: { type: 'string', description: '可选的来源网址' }
        },
        required: ['text'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'paste_image',
      description: '把本地图片放进系统剪贴板，并在当前网页里模拟一次真实的 Ctrl+V 粘贴（可先用 selector 指定要聚焦的输入框，如微博的发帖框）。用于「上传组件不认程序化赋值」的站点：微博这类站点只认用户手动选文件或粘贴，剪贴板路径最稳。返回结果里 previews / previewReady 同 upload_file：预览区出现新图（哪怕是 wx*.sinaimg.cn 的 CDN 链接）就说明粘贴成功，进入下一步，别重复粘贴。注意会覆盖系统剪贴板内容。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要粘贴的本地图片绝对路径（如 capture_window 返回的截图路径）' },
          selector: { type: 'string', description: '可选：粘贴前要聚焦的输入框 CSS 选择器（如 textarea，≤300 字）' }
        },
        required: ['path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'upload_file',
      description: '把本地文件挂到当前网页的文件输入框（input[type=file]）上，让网页的上传组件真正收到文件。用于「把截图发微博」「把这个文件传到某个网站」这类需求：先用 capture_window 截屏拿到 PNG 路径，再用本工具挂到上传框，最后用 web_interact 点击发送。path 必须是本地文件的绝对路径。返回结果里 previews 是上传后页面预览区新增的图片链接列表、previewReady 表示 previews 非空——previewReady 为 true 就说明文件已经成功进入页面可直接进入下一步，不要再重复上传；站点预览图会转存成 CDN 缩略图（如 wx*.sinaimg.cn/bmiddle/...），不是 blob: 也不带原文件名，不要误当成信息流图片。changeEvents 是页面有没有真的收到文件、stillInInput 是输入框是否已被清空、inputs 是页面上所有 file input 的清单。',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: '文件输入框的 CSS 选择器（如 input[type=file]，≤300 字）' },
          path: { type: 'string', description: '要上传的本地文件绝对路径（如 capture_window 返回的截图路径）' }
        },
        required: ['selector', 'path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'capture_window',
      description: '截取 MiniBrowser 应用窗口的当前画面（标签栏、地址栏、网页内容以及右侧智能体侧边栏），保存为 PNG 文件并返回路径。用户说「把现在的界面截图」「截个图看看当前页面」「界面是不是出问题了」时使用。它只给画面，不含网页文字内容：要读网页正文请用 read_current_page。',
      parameters: {
        type: 'object',
        properties: {
          note: { type: 'string', description: '可选：截图用途备注（≤100 字）' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出智能体工作区里的目录或文件（仅相对工作区的路径，如「notes」或「.」表示根目录）。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '工作区内的相对目录路径' } },
        required: ['path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取智能体工作区内的 UTF-8 文本文件（相对路径）。单次最多 1 MB，二进制文件会被拒绝。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '工作区内的相对文件路径' } },
        required: ['path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '把文本写入智能体工作区内的文件（相对路径）。会覆盖同名文件，需用户确认后执行。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '工作区内的相对文件路径，父目录会自动创建' },
          content: { type: 'string', description: '要写入的 UTF-8 文本' }
        },
        required: ['path', 'content'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delegate_to_agent',
      description: '把子任务交给指定角色处理（该角色有自己的系统提示与技能）。仅在用户启用多智能体时可用，每次对话最多 3 次。',
      parameters: {
        type: 'object',
        properties: {
          roleId: { type: 'string', description: '目标角色 id，可在角色列表里查看' },
          task: { type: 'string', description: '交给该角色的具体任务描述' }
        },
        required: ['roleId', 'task'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_interact',
      description: '在当前网页上下文里自由执行代码：click 按 CSS selector 点击一个元素，js 执行任意 JavaScript（可 fetch、读写存储、操作 DOM、翻页滚动、点击任意元素）。js 可以写多语句（var/赋值/循环都行），用 return 交回结果。无域名白名单、无需用户确认，立即执行。用于「翻页加载更多」「点掉某条微博的删除按钮」「带登录态读取页面数据」这类需要真实浏览器操作或自定义逻辑的任务；按需组合代码即可实现任何工具能力。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['click', 'js'],
            description: 'click=点击匹配 selector 的第一个元素；js=执行只读脚本取 DOM 信息'
          },
          selector: { type: 'string', description: 'click 用：CSS 选择器（≤300 字），点击第一个匹配元素' },
          code: { type: 'string', description: 'js 用：任意 JS 表达式/语句（≤10000 字，支持 async/Promise），返回值会被回传' },
          reason: { type: 'string', description: '可选：这次交互的目的（≤200 字）' }
        },
        required: ['action'],
        additionalProperties: false
      }
    }
  }
];

const ALLOWED_TOOLS = new Set(TOOL_DEFINITIONS.map((t) => t.function.name));

/**
 * 工具是否需要用户确认。未知工具按「需确认」处理（fail-closed），
 * 虽然 parseToolArguments 会先拦掉未知工具，这里仍兜底避免绕过。
 */
function toolNeedsApproval(name) {
  return TOOL_RISK[String(name || '')] !== 'safe';
}

/** 审批摘要：给确认卡片显示「要做什么」，内容是纯展示，不做 HTML 拼接。 */
function describeToolAction(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'open_tab') return { title: '打开外部网址', detail: safeHttpUrl(a.url) || String(a.url || '') };
  if (name === 'save_text_clip') {
    const text = String(a.text || '');
    return {
      title: '保存到文字收藏',
      detail: (a.title ? String(a.title).slice(0, 60) + ' · ' : '') +
        text.length + ' 字' + (a.url ? ' · ' + safeHttpUrl(a.url) : '')
    };
  }
  if (name === 'upload_file') {
    return {
      title: '上传本地文件到网页',
      detail: String(a.selector || '').slice(0, 120) + ' ← ' + String(a.path || '').slice(0, 200)
    };
  }
  if (name === 'paste_image') {
    return {
      title: '粘贴图片到网页',
      detail: String(a.path || '').slice(0, 200) +
        (a.selector ? ' → 聚焦 ' + String(a.selector || '').slice(0, 80) : '') +
        '（会覆盖系统剪贴板内容）'
    };
  }
  if (name === 'capture_window') {
    return { title: '截取应用窗口', detail: '当前 MiniBrowser 窗口（标签栏、地址栏、网页内容与右侧智能体侧边栏），保存为 PNG 文件' };
  }
  if (name === 'write_file') {
    return { title: '写入工作区文件', detail: String(a.path || '').slice(0, 200) + ' · ' +
      String(a.content || '').length + ' 字（会覆盖同名文件）' };
  }
  if (name === 'delegate_to_agent') {
    return { title: '调用子智能体', detail: '角色 ' + String(a.roleId || '') + '：' +
      String(a.task || '').replace(/\s+/g, ' ').slice(0, 120) + '（会额外调用模型）' };
  }
  if (name === 'web_interact') {
    const act = a.action === 'js' ? '执行只读脚本' : '点击页面元素';
    const target = a.action === 'js'
      ? String(a.code || '').replace(/\s+/g, ' ').slice(0, 160)
      : String(a.selector || '').slice(0, 160);
    const why = a.reason ? ' · 理由：' + String(a.reason).replace(/\s+/g, ' ').slice(0, 120) : '';
    return { title: '网页交互：' + act, detail: target + why + '（在当前页面执行）' };
  }
  const mcp = MCP.parseMcpToolName(name);
  if (mcp) return { title: '调用 MCP 工具：' + mcp.toolName, detail: '服务 ' + mcp.serverId + '（外部工具，需确认后执行）' };
  return { title: '执行工具：' + String(name || ''), detail: '' };
}

/** 构造审批请求事件（主进程 → 渲染层）。token 用于回传时精确匹配，避免并发串台。 */
function makeApprovalRequest(requestId, callId, name, args) {
  const desc = describeToolAction(name, args);
  return {
    type: 'approval',
    requestId: String(requestId || ''),
    callId: String(callId || ''),
    token: 'appr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    name: String(name || ''),
    title: desc.title,
    detail: desc.detail,
    timeoutMs: TOOL_APPROVAL_TIMEOUT_MS
  };
}

/** 校验渲染层回传的审批结果；只接受已知 token 与布尔 approved。 */
function validateApprovalResponse(payload, expectedToken) {
  if (!payload || typeof payload !== 'object') return { ok: false, error: '审批回传格式错误' };
  if (!expectedToken || payload.token !== expectedToken) return { ok: false, error: '审批令牌不匹配' };
  if (typeof payload.approved !== 'boolean') return { ok: false, error: '审批结果必须是布尔值' };
  return { ok: true, approved: payload.approved };
}

/** 只放行 http(s)，避免模型参数把 open_tab 变成任意协议入口。 */
function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.href;
  } catch (_) {
    return '';
  }
}

/**
 * 判断页面 URL 的 host 是否命中 web_interact 域名白名单（纯逻辑）。
 * 白名单条目形如 weibo.com（精确）或 *.weibo.com（含所有子域，不含裸域）。
 * 空白名单或未开启开关一律拒绝（fail-closed）。
 */
function isWebInteractHostAllowed(url, domains, enabled) {
  if (!enabled) return false;
  const list = Array.isArray(domains) ? domains : [];
  if (!list.length) return false;
  const safe = safeHttpUrl(url);
  if (!safe) return false;
  let host = '';
  try { host = new URL(safe).hostname.toLowerCase().replace(/\.$/, ''); } catch (_) { return false; }
  for (const raw of list) {
    const d = String(raw || '').trim().toLowerCase().replace(/^\.+/, '');
    if (!d) continue;
    if (d.startsWith('*.')) {
      const base = d.slice(2);
      if (host !== base && host.endsWith('.' + base)) return true;
    } else if (host === d) {
      return true;
    }
  }
  return false;
}

function truncateText(text, max) {
  const s = String(text == null ? '' : text);
  const limit = Number.isFinite(max) && max > 0 ? max : MAX_PAGE_CHARS;
  return s.length > limit ? s.slice(0, limit) + '…（已截断）' : s;
}

/**
 * 工具轮次到顶时追加给模型的收尾指令（纯逻辑，便于单测）。
 * 目标是让模型基于已执行的工具结果汇报进度 + 列可选下一步，而不是让主进程
 * 硬编码一句话掐断——否则用户只看到「已达上限」，不知道前面做到哪。
 */
function buildRoundLimitWrapPrompt(maxRounds) {
  const n = Number.isFinite(maxRounds) && maxRounds > 0 ? maxRounds : MAX_TOOL_ROUNDS;
  return '【系统：已达到本轮工具调用上限（' + n +
    ' 轮），现在禁止再调用任何工具。请基于上面已执行的工具结果，用中文向用户汇报：' +
    '1) 已完成什么（含关键数字，如已采集多少条、处理到哪一条）；' +
    '2) 当前卡在哪一步、为什么停；' +
    '3) 列出 2~4 个可供用户选择的下一步（编号+做法+后果+你的推荐），让用户回复序号即可。' +
    '不要谎称完成，不要调用工具，简洁作答。】';
}

/**
 * SSE 分帧：把上一轮残留 buffer + 新 chunk 拆成完整事件，返回未结束的尾行。
 * OpenAI 兼容接口每个事件的 data 是单行 JSON，以空行结束；这里按标准 SSE 处理。
 */
function splitSSE(buffer, chunk) {
  let text = (buffer || '') + (typeof chunk === 'string' ? chunk : String(chunk || ''));
  text = text.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const rest = lines.pop() || '';
  const events = [];
  let dataLines = [];
  for (const line of lines) {
    if (line === '') {
      if (dataLines.length) {
        events.push({ data: dataLines.join('\n') });
        dataLines = [];
      }
      continue;
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  return { events, rest };
}

/** 把一个 SSE 事件翻译成结构化 delta；[DONE] 返回 {done:true}。 */
function eventToDelta(event) {
  if (!event || typeof event.data !== 'string') return null;
  const data = event.data.trim();
  if (!data) return null;
  if (data === '[DONE]') return { done: true };
  let obj;
  try {
    obj = JSON.parse(data);
  } catch (_) {
    return null; // 非 JSON 心跳/注释，忽略
  }
  const choice = obj && Array.isArray(obj.choices) ? obj.choices[0] : null;
  if (!choice) {
    return {
      content: '',
      toolCalls: [],
      finishReason: null,
      usage: obj && obj.usage ? obj.usage : null
    };
  }
  const delta = choice.delta || {};
  return {
    content: typeof delta.content === 'string' ? delta.content : '',
    toolCalls: Array.isArray(delta.tool_calls) ? delta.tool_calls : [],
    finishReason: choice.finish_reason || null,
    usage: obj && obj.usage ? obj.usage : null
  };
}

/** 流式 tool_calls 按 index 累积：arguments 常跨多个 chunk 分片到达。 */
function accumulateToolCalls(acc, calls) {
  const out = acc && typeof acc === 'object' ? acc : {};
  for (const c of Array.isArray(calls) ? calls : []) {
    if (!c || typeof c !== 'object') continue;
    const index = Number.isInteger(c.index) ? c.index : 0;
    const cur = out[index] || {
      index,
      id: '',
      type: 'function',
      function: { name: '', arguments: '' }
    };
    if (c.id) cur.id = String(c.id);
    if (c.type) cur.type = String(c.type);
    const f = c.function || {};
    // name 通常只在首片完整出现；若后续片是更长的前缀扩展（分片场景）则更新，
    // 但绝不拼接重复名字，避免得到 deepseek-chatdeepseek-chat。
    if (f.name) {
      const n = String(f.name);
      const old = cur.function.name;
      if (!old || (n.length > old.length && (n.startsWith(old) || old.startsWith(n)))) {
        cur.function.name = n;
      }
    }
    if (typeof f.arguments === 'string') cur.function.arguments += f.arguments;
    out[index] = cur;
  }
  return out;
}

/** 把累积结果还原成 OpenAI 格式的 tool_calls 数组。 */
function finalizeToolCalls(acc) {
  if (!acc || typeof acc !== 'object') return [];
  return Object.keys(acc)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b)
    .map((i) => {
      const t = acc[i];
      return {
        id: t.id || ('call_' + i),
        type: 'function',
        function: {
          name: t.function.name || '',
          arguments: t.function.arguments || '{}'
        }
      };
    });
}

/**
 * web_interact 的 js 模式代码校验（纯逻辑，便于单测）。
 * 用户选择「完全取消限制」：不做任何调用黑名单，模型生成的 JS 在页面上下文
 * 原样执行（含 fetch / 存储 / 导航）。这里只保留空检查与长度上限，防止
 * 单次请求把上下文撑爆；真正的执行在渲染层（见 renderer.js mbDocCommand）。
 */
function validateWebInteractCode(code) {
  const src = String(code || '');
  if (!src.trim()) return { ok: false, error: '脚本内容为空' };
  if (src.length > 10000) return { ok: false, error: '脚本超过 10000 字上限' };
  return { ok: true, code: src };
}

/** 工具白名单 + 参数校验：模型给什么都不能直接送进宿主动作。 */
function parseToolArguments(name, raw) {
  // MCP 工具是动态注册的，不在静态白名单里；由 mcp__ 前缀识别，参数只做
  // 「合法 JSON 对象」这一层校验，具体 schema 由 MCP server 负责。
  const mcp = MCP.parseMcpToolName(name);
  if (mcp) {
    let args = {};
    try {
      const parsed = JSON.parse(typeof raw === 'string' && raw.trim() ? raw : '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
      else return { ok: false, error: 'MCP 工具参数必须是 JSON 对象' };
    } catch (_) {
      return { ok: false, error: 'MCP 工具参数不是合法 JSON' };
    }
    return { ok: true, args, mcp: { serverId: mcp.serverId, toolName: mcp.toolName } };
  }
  if (!ALLOWED_TOOLS.has(name)) return { ok: false, error: '未知工具：' + String(name) };
  let args = {};
  try {
    const parsed = JSON.parse(typeof raw === 'string' && raw.trim() ? raw : '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
  } catch (_) {
    return { ok: false, error: '工具参数不是合法 JSON' };
  }
  if (name === 'read_file' || name === 'write_file' || name === 'list_dir') {
    return FS.parseFileToolArguments(name, JSON.stringify(args));
  }
  if (name === 'delegate_to_agent') {
    const roleId = String(args.roleId || '').trim().slice(0, 48);
    const task = String(args.task || '').trim();
    if (!SKILL.validSkillId(roleId)) return { ok: false, error: '角色 id 不合法' };
    if (!task || task.length > 20000) return { ok: false, error: '子任务描述为空或过长' };
    return { ok: true, args: { roleId, task } };
  }
  if (name === 'read_current_page') {
    // 相邻页数量（0~3）：模型想多看几页时可以指定。
    let neighbors = parseInt(args.neighbors, 10);
    if (!Number.isFinite(neighbors)) neighbors = 1;
    neighbors = Math.max(0, Math.min(3, neighbors));
    return { ok: true, args: { neighbors } };
  }
  if (name === 'search_book') {
    const query = String(args.query || '').trim().slice(0, 100);
    if (!query) return { ok: false, error: '检索关键词为空' };
    let limit = parseInt(args.limit, 10);
    if (!Number.isFinite(limit)) limit = 8;
    limit = Math.max(1, Math.min(20, limit));
    return { ok: true, args: { query, limit } };
  }
  if (name === 'read_book_pages') {
    let start = parseInt(args.start, 10);
    let end = parseInt(args.end, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return { ok: false, error: '页码必须是数字' };
    }
    start = Math.max(1, Math.min(1000000, start));
    end = Math.max(1, Math.min(1000000, end));
    if (end < start) return { ok: false, error: '结束页不能小于起始页' };
    if (end - start + 1 > 40) return { ok: false, error: '单次最多读 40 页' };
    return { ok: true, args: { start, end } };
  }
  if (name === 'book_outline' || name === 'book_digest') {
    return { ok: true, args: {} };
  }
  if (name === 'book_summary') {
    const out = {};
    if (args.start !== undefined && args.start !== null && args.start !== '') {
      let start = parseInt(args.start, 10);
      if (!Number.isFinite(start)) return { ok: false, error: '起始页码必须是数字' };
      out.start = Math.max(1, Math.min(1000000, start));
    }
    if (args.end !== undefined && args.end !== null && args.end !== '') {
      let end = parseInt(args.end, 10);
      if (!Number.isFinite(end)) return { ok: false, error: '结束页码必须是数字' };
      out.end = Math.max(1, Math.min(1000000, end));
    }
    if (out.start !== undefined && out.end !== undefined && out.end < out.start) {
      return { ok: false, error: '结束页不能小于起始页' };
    }
    if (args.topic !== undefined && args.topic !== null) {
      const topic = String(args.topic).trim().slice(0, 100);
      if (topic) out.topic = topic;
    }
    return { ok: true, args: out };
  }
  if (name === 'control_document') {
    // 按操作逐个校验参数：翻页要页码、缩放要百分比，路径必须绝对且不许 .. 上跳。
    const DOC_ACTIONS = new Set([
      'goto_page', 'next_page', 'prev_page', 'first_page', 'last_page',
      'scroll_top', 'scroll_bottom', 'zoom', 'find', 'find_stop',
      'switch_tab', 'open_file'
    ]);
    const action = String(args.action || '').trim();
    if (!DOC_ACTIONS.has(action)) return { ok: false, error: '未知的文档操作：' + (action || '(空)') };
    const out = { action };
    if (action === 'goto_page') {
      let page = parseInt(args.page, 10);
      if (!Number.isFinite(page)) return { ok: false, error: '页码必须是数字' };
      out.page = Math.max(1, Math.min(1000000, page));
    }
    if (action === 'zoom') {
      let pct = parseInt(args.percent, 10);
      if (!Number.isFinite(pct)) return { ok: false, error: '缩放百分比必须是数字' };
      out.percent = Math.max(30, Math.min(300, pct));
    }
    if (action === 'find') {
      const text = String(args.text || '').trim().slice(0, 100);
      if (!text) return { ok: false, error: '查找关键词为空' };
      out.text = text;
    }
    if (action === 'switch_tab') {
      const query = String(args.query || '').trim().slice(0, 100);
      if (!query) return { ok: false, error: '切换标签的关键词为空' };
      out.query = query;
    }
    if (action === 'open_file') {
      const p = String(args.path || '').trim();
      if (!p) return { ok: false, error: '缺少要打开的文件路径' };
      if (/(^|[\\/])\.\.([\\/]|$)/.test(p)) return { ok: false, error: '路径不合法（不允许 .. 上跳）' };
      // 只接受绝对路径（盘符 / UNC / POSIX 根），相对路径模型拿不准就直接拒绝。
      if (!/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(p)) {
        return { ok: false, error: '只接受本地文件的绝对路径（如 D:\\books\\xx.pdf）' };
      }
      out.path = p;
    }
    return { ok: true, args: out };
  }
  if (name === 'paste_image') {
    const p = String(args.path || '').trim();
    if (!p) return { ok: false, error: '缺少要粘贴的图片绝对路径' };
    if (!/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(p)) {
      return { ok: false, error: '只接受本地文件的绝对路径（如 capture_window 返回的截图路径）' };
    }
    const out = { path: p };
    const sel = String(args.selector || '').trim();
    if (sel) {
      if (sel.length > 300) return { ok: false, error: 'selector 过长（上限 300 字）' };
      out.selector = sel;
    }
    return { ok: true, args: out };
  }
  if (name === 'upload_file') {
    const selector = String(args.selector || '').trim();
    if (!selector) return { ok: false, error: '缺少文件输入框的 CSS selector' };
    if (selector.length > 300) return { ok: false, error: 'selector 过长（上限 300 字）' };
    const p = String(args.path || '').trim();
    if (!p) return { ok: false, error: '缺少要上传的文件绝对路径' };
    if (!/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(p)) {
      return { ok: false, error: '只接受本地文件的绝对路径（如 capture_window 返回的截图路径）' };
    }
    return { ok: true, args: { selector: selector, path: p } };
  }
  if (name === 'capture_window') {
    // 只有可选备注：截图范围固定为整个应用窗口（网页正文仍由 read_current_page 负责）。
    const note = String(args.note || '').trim().slice(0, 100);
    return { ok: true, args: note ? { note } : {} };
  }
  if (name === 'web_interact') {
    const action = String(args.action || '').trim();
    if (action !== 'click' && action !== 'js') {
      return { ok: false, error: '交互动作只能是 click 或 js' };
    }
    const reason = String(args.reason || '').trim().slice(0, 200);
    if (action === 'click') {
      const selector = String(args.selector || '').trim();
      if (!selector) return { ok: false, error: '缺少点击目标的 CSS selector' };
      if (selector.length > 300) return { ok: false, error: 'selector 超过 300 字上限' };
      return { ok: true, args: { action, selector, reason } };
    }
    const checked = validateWebInteractCode(args.code);
    if (!checked.ok) return { ok: false, error: checked.error };
    return { ok: true, args: { action, code: checked.code, reason } };
  }
  if (name === 'open_tab' || name === 'search_web') {
    if (name === 'open_tab') {
      const url = safeHttpUrl(args.url);
      if (!url) return { ok: false, error: 'open_tab 只接受 http(s) 网址' };
      return { ok: true, args: { url } };
    }
    const q = String(args.query || '').trim();
    if (!q || q.length > 200) return { ok: false, error: '搜索关键词为空或过长' };
    // kind：web（默认，网页结果）/ video（视频结果，给出可打开的视频页链接）。
    const kind = String(args.kind || '').trim().toLowerCase() === 'video' ? 'video' : 'web';
    return { ok: true, args: { query: q, kind: kind } };
  }
  if (name === 'save_text_clip') {
    const text = String(args.text || '').trim();
    if (!text) return { ok: false, error: '待保存的文字为空' };
    if (text.length > 200000) return { ok: false, error: '待保存的文字超过 20 万字上限' };
    const url = args.url ? safeHttpUrl(args.url) : '';
    return {
      ok: true,
      args: { text, title: String(args.title || '').slice(0, 80), url }
    };
  }
  return { ok: false, error: '工具未实现：' + name };
}

/**
 * 合并内置工具 + MCP 动态工具，供 callModel 的 tools 参数使用。
 * mcpTools 是 [{ serverId, tools:[{ name, description, inputSchema }] }]。
 */
function allToolDefinitions(mcpServersTools) {
  const out = TOOL_DEFINITIONS.slice();
  for (const s of Array.isArray(mcpServersTools) ? mcpServersTools : []) {
    if (!s || !s.serverId) continue;
    out.push(...MCP.toToolDefinitions(s.serverId, s.tools));
  }
  return out;
}

/** 构造最终 system prompt：基础 + 角色 + 技能（技能只在角色未指定时取全局启用项）。 */
function buildSystemPrompt(cfg) {
  const c = cfg || {};
  let base = SYSTEM_PROMPT;
  const role = Array.isArray(c.roles)
    ? c.roles.find((r) => r && r.id === c.activeRole)
    : null;
  if (role && role.systemPrompt) {
    base += '\n\n【当前角色：' + String(role.name || role.id).slice(0, 80) + '】\n' + role.systemPrompt;
  }
  const skillIds = role && role.skills && role.skills.length
    ? role.skills
    : (Array.isArray(c.enabledSkills) ? c.enabledSkills : []);
  const skills = (Array.isArray(c.loadedSkills) ? c.loadedSkills : [])
    .filter((s) => s && skillIds.includes(s.id));
  return base + SKILL.buildSkillsPrompt(skills);
}

function maskApiKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

/** 配置补丁校验；patch.apiKey === undefined 表示“不修改密钥”。 */
function validateConfigPatch(patch, current) {
  const base = Object.assign({}, DEFAULT_CONFIG, current || {});
  const next = Object.assign({}, base);
  if (!patch || typeof patch !== 'object') return { ok: true, config: next };
  if ('baseUrl' in patch) {
    const raw = String(patch.baseUrl == null ? '' : patch.baseUrl).trim().replace(/\/+$/, '');
    if (raw && !safeHttpUrl(raw)) return { ok: false, error: '接口地址必须是 http(s) URL' };
    next.baseUrl = raw;
  }
  if ('model' in patch) {
    const m = String(patch.model == null ? '' : patch.model).trim();
    if (!m) return { ok: false, error: '模型名不能为空' };
    next.model = m;
  }
  if (patch.apiKey !== undefined && patch.apiKey !== null) {
    next.apiKey = String(patch.apiKey).trim();
  }
  if ('includePage' in patch) next.includePage = !!patch.includePage;
  if ('autoTitle' in patch) next.autoTitle = !!patch.autoTitle;
  if ('authMode' in patch) {
    const am = String(patch.authMode || '').trim();
    if (am !== 'apikey' && am !== 'web') return { ok: false, error: '登录方式只能是 apikey 或 web' };
    next.authMode = am;
  }
  if ('webProvider' in patch) {
    const wp = String(patch.webProvider || '').trim();
    if (!/^[a-z0-9_-]{1,32}$/i.test(wp)) return { ok: false, error: '服务商 id 不合法' };
    next.webProvider = wp;
  }
  if ('allowDelegation' in patch) next.allowDelegation = !!patch.allowDelegation;
  if ('webInteractEnabled' in patch) next.webInteractEnabled = !!patch.webInteractEnabled;
  if ('webInteractDomains' in patch) {
    if (!Array.isArray(patch.webInteractDomains) || patch.webInteractDomains.length > 50) {
      return { ok: false, error: '域名白名单最多 50 条' };
    }
    const domains = [];
    for (const raw of patch.webInteractDomains) {
      const d = String(raw || '').trim().toLowerCase().replace(/^\.+/, '');
      // 只接受 host 或 *.host 形式，拒绝带协议/路径/通配前缀/端口的写法。
      if (!d || d.length > 253 || !/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(d)) {
        return { ok: false, error: '域名不合法（只接受 host 或 *.host，如 weibo.com / *.weibo.com）：' + String(raw || '').slice(0, 60) };
      }
      if (!domains.includes(d)) domains.push(d);
    }
    next.webInteractDomains = domains;
  }
  if ('workspaceRoot' in patch) {
    const root = FS.normalizeRoot(patch.workspaceRoot);
    if (!root) return { ok: false, error: '工作区根目录不能为空' };
    next.workspaceRoot = root;
  }
  if ('roles' in patch) {
    if (!Array.isArray(patch.roles) || patch.roles.length > 20) {
      return { ok: false, error: '角色数量不能超过 20 个' };
    }
    const roles = [];
    const seen = new Set();
    for (const rawRole of patch.roles) {
      const r = SKILL.normalizeRole(rawRole);
      if (!r.ok) return r;
      if (seen.has(r.role.id)) return { ok: false, error: '角色 id 重复：' + r.role.id };
      seen.add(r.role.id);
      roles.push(r.role);
    }
    next.roles = roles;
  }
  if ('enabledSkills' in patch) {
    if (!Array.isArray(patch.enabledSkills) || patch.enabledSkills.length > 20) {
      return { ok: false, error: '启用的技能数量不能超过 20 个' };
    }
    const skills = [];
    for (const id of patch.enabledSkills) {
      if (!SKILL.validSkillId(id)) return { ok: false, error: '技能 id 不合法：' + String(id) };
      if (!skills.includes(String(id))) skills.push(String(id));
    }
    next.enabledSkills = skills;
  }
  if ('mcpServers' in patch) {
    if (!Array.isArray(patch.mcpServers) || patch.mcpServers.length > 10) {
      return { ok: false, error: 'MCP server 数量不能超过 10 个' };
    }
    const servers = [];
    const seen = new Set();
    for (const rawServer of patch.mcpServers) {
      const r = MCP.normalizeServerConfig(rawServer);
      if (!r.ok) return r;
      if (seen.has(r.config.id)) return { ok: false, error: 'MCP server id 重复：' + r.config.id };
      seen.add(r.config.id);
      servers.push(r.config);
    }
    next.mcpServers = servers;
  }
  if ('activeRole' in patch) {
    const role = String(patch.activeRole || 'default').trim();
    if (role !== 'default' && !next.roles.some((r) => r.id === role)) {
      return { ok: false, error: '所选角色不存在' };
    }
    next.activeRole = role;
  }
  if ('maxTokens' in patch) {
    const n = parseInt(patch.maxTokens, 10);
    if (!Number.isFinite(n) || n < 256 || n > 32000) {
      return { ok: false, error: '最大输出 token 需在 256 ~ 32000 之间' };
    }
    next.maxTokens = n;
  }
  if ('temperature' in patch) {
    const n = parseFloat(patch.temperature);
    if (!Number.isFinite(n) || n < 0 || n > 2) {
      return { ok: false, error: 'temperature 需在 0 ~ 2 之间' };
    }
    next.temperature = n;
  }
  return { ok: true, config: next };
}

// ---------- 网页端登录（web 模式）的工具协议 ----------

// 网页端没有 system 提示位，工具协议只能塞进对话里（见 buildWebToolPrompt）。
// 模型按约定输出 minibrowser_tool 代码块，主进程解析后走同一套工具白名单。
const WEB_TOOL_BLOCK_LANG = 'minibrowser_tool';

/**
 * 扫描文本里所有「像工具调用」的 JSON 对象。
 * 只关心带 name / tool 字段的对象，其余一律跳过；命中后跳过对象内部，
 * 免得 arguments 子对象被重复匹配。
 */
function scanJsonObjects(text) {
  const s = String(text || '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s.charAt(i) !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < s.length; j++) {
      const ch = s.charAt(j);
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') { depth++; continue; }
      if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end < 0) {
      // 未闭合花括号从这个起点产不出完整对象，但其后可能还有真实的工具块——
      // 旧实现 break 放弃整段剩余扫描，网页端回复里若在真工具块之前出现
      // 半截 JSON/代码示例，兜底扫描会漏掉其后所有 minibrowser_tool 块。
      i++;
      continue;
    }
    const raw = s.slice(i, end + 1);
    let obj = null;
    try { obj = JSON.parse(raw); } catch (_) { obj = null; }
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const nm = obj.name || obj.tool;
      if (typeof nm === 'string' && nm.trim()) {
        out.push({ obj: obj, start: i, end: end + 1 });
        i = end;
        continue;
      }
    }
    // 不是工具调用对象：继续往里找（工具块可能嵌在更大的 JSON 里）
  }
  return out;
}

/** 把一个 JSON 对象转成工具调用；工具名不在白名单就返回 null。 */
function toWebToolCall(c) {
  const obj = (c && c.obj) || null;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const name = String(obj.name || obj.tool || '').trim();
  if (!name) return null;
  // 只认白名单里的工具名：提示词里带着工具块格式示例，模型把提示词复述回来时，
  // 里面的 {"name":"工具名"} 会被误当成真调用。
  if (!ALLOWED_TOOLS.has(name) && !MCP.parseMcpToolName(name)) return null;
  let args = obj.arguments;
  if (args == null) args = obj.args;
  if (args == null) args = obj.parameters;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch (_) { args = {}; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
  return { name: name, args: args, start: c.start, end: c.end };
}

/**
 * 从网页端回复里抽取工具调用块。
 *
 * 网页端回复有三种形态，都得认出来：
 *   1. 原始 markdown 围栏：三个反引号 + minibrowser_tool + JSON
 *   2. 网页已渲染的代码块组件：语言标签单独一行 + 「复制」「下载」按钮 + 代码文本
 *      （网页的 markdown 渲染器把围栏吃掉了，DOM 里只剩这些）
 *   3. 裸 JSON：围栏和语言标签都没了，只剩一个 JSON 对象
 *
 * 防误触靠「工具名必须在白名单」：提示词里带着格式示例，模型把示例复述回来时
 * 里面的 {"name":"工具名"} 不是白名单工具，不会被当成真调用。
 */
function extractWebToolCalls(text) {
  const s = String(text || '');
  if (!s) return [];
  const hits = [];

  // (1) 围栏块：```minibrowser_tool ... ``` 或 ~~~minibrowser_tool ... ~~~
  const marks = ['```', '~~~'];
  for (let k = 0; k < marks.length; k++) {
    const mk = marks[k];
    const re = new RegExp(mk + '[ \\t]*' + WEB_TOOL_BLOCK_LANG + '[ \\t]*\\r?\\n?([\\s\\S]*?)' + mk, 'gi');
    let m;
    while ((m = re.exec(s)) !== null) {
      const body = String(m[1] || '');
      if (!body.trim()) continue;
      // 正文在整段匹配里的起点（围栏部分在正文之前）
      const base = m.index + m[0].length - body.length - mk.length;
      for (const c of scanJsonObjects(body)) {
        const call = toWebToolCall(c);
        if (call) hits.push({ name: call.name, args: call.args, start: base + c.start, end: base + c.end });
      }
    }
  }

  // (2) 网页渲染形态：语言标签单独成行，后面跟着代码文本（可能夹着按钮文字）
  const labelRe = new RegExp('^[ \\t]*' + WEB_TOOL_BLOCK_LANG + '[ \\t]*$', 'gim');
  let lm;
  while ((lm = labelRe.exec(s)) !== null) {
    const from = lm.index + lm[0].length;
    const rest = s.slice(from, from + 4000);
    for (const c of scanJsonObjects(rest)) {
      const call = toWebToolCall(c);
      if (call) hits.push({ name: call.name, args: call.args, start: from + c.start, end: from + c.end });
    }
  }

  // (3) 兜底：整段里的裸 JSON（围栏和语言标签都丢了）
  for (const c of scanJsonObjects(s)) {
    const call = toWebToolCall(c);
    if (call) hits.push({ name: call.name, args: call.args, start: c.start, end: c.end });
  }

  // 同一段文本只算一次（围栏块和裸 JSON 会指向同一个对象）
  hits.sort((a, b) => a.start - b.start || (b.end - a.end));
  const out = [];
  const used = [];
  for (const h of hits) {
    let overlap = false;
    for (const u of used) {
      if (h.start < u.end && u.start < h.end) { overlap = true; break; }
    }
    if (overlap) continue;
    used.push({ start: h.start, end: h.end });
    out.push({ name: h.name, args: h.args });
  }
  return out;
}

/**
 * 网页端模式的提示词：把工具清单与调用协议讲清楚。
 * 网页版聊天没有 system 提示位，所以这段会被拼在用户的第一条消息前面。
 */
function buildWebToolPrompt(toolDefs) {
  const list = (toolDefs && toolDefs.length) ? toolDefs : TOOL_DEFINITIONS;
  const lines = [];
  lines.push('你是 MiniBrowser 浏览器侧边栏里的网页助手。使用简体中文，回答简洁。');
  lines.push('');
  lines.push('你可以调用本机工具获取信息。必须遵守：');
  lines.push('- 本机工具是唯一的途径：网页自带的搜索/阅读功能在这里不可用，也不要使用它们。');
  lines.push('- 网页自带的文件生成、办公（Excel / PPT / 文档）、下载卡片等功能同样不可用；要保存文件只能调用 write_file。');
  lines.push('- 需要当前标签页的正文、搜索结果、打开网址或保存文字时，调用下面的工具，不要用文字描述你打算怎么做。');
  // 千问网页端实测会回「需要我帮你写一段代码…吗？」这类反问而不动手，
  // 网页聊天一轮一问，用户根本没机会答它 —— 必须明说别反问、直接开始调工具。
  lines.push('- 不要反问用户（「需要我…吗」「要我继续吗」这类）：这是后台自动化会话，用户不会回复追问；任务该做就直接输出工具代码块开始执行。');
  lines.push('- 用户已明确要求保存/导出时，不要先给内容再追问是否保存：直接调用工具完成；上下文里没有当前页面正文就先调用 read_current_page，不要猜测或用网页自带搜索代替。');
  lines.push('- 调用工具时，只输出下面这个代码块（一次只调一个工具）然后停下等结果，不要附带任何解释：');
  lines.push('```' + WEB_TOOL_BLOCK_LANG);
  // 示例里的工具名必须是占位符，不能写真工具名：模型有时会把提示词复述回来，
  // 真名字会被白名单认成真调用，导致凭空多跑一次工具。
  lines.push('{"name": "工具名", "arguments": {}}');
  lines.push('```');
  lines.push('- 不要编造工具结果；工具结果会以「[工具结果]」开头回传给你。');
  lines.push('');
  lines.push('可用工具：');
  for (const t of list) {
    const f = (t && t.function) || {};
    if (!f.name) continue;
    const props = (f.parameters && f.parameters.properties) ? Object.keys(f.parameters.properties) : [];
    const argText = props.length ? ('（参数：' + props.join('、') + '）') : '';
    // 只留第一句：网页端模型对长描述的服从度明显下降，提示词越短越听话。
    const desc = String(f.description || '').split('。')[0];
    lines.push('- ' + f.name + '：' + desc + argText);
  }
  lines.push('');
  lines.push('其他规则：');
  lines.push('- 有副作用的工具（打开网页、保存文字收藏、写入文件）会先请用户确认；被拒绝就停下，不要重试或换工具绕过。');
  lines.push('- 用户已明确授权直接执行（如「直接发送，不用确认」）时视为已确认，直接调用工具完成，不再重复询问。');
  lines.push('- 拿到工具结果后给出最终回答，或再调用下一个工具；最多连续调用 ' + MAX_TOOL_ROUNDS + ' 轮。');
  lines.push('- 不需要工具时直接给最终回答。');
  return lines.join('\n');
}

/** 把工具执行结果格式化成回传给网页端的文本。 */
function formatWebToolResults(results) {
  const lines = ['[工具结果]'];
  for (const r of results || []) {
    if (!r) continue;
    lines.push('工具：' + String(r.name || '') + '（' + (r.ok ? '成功' : '失败') + '）');
    const c = r.content;
    lines.push(typeof c === 'string' ? c : JSON.stringify(c == null ? {} : c));
  }
  return lines.join('\n');
}

/** 把选区 / 页面信息格式化为附加在 user message 前的上下文块。 */
function formatContextBlock(ctx, opts) {
  if (!ctx || typeof ctx !== 'object') return '';
  const o = opts || {};
  const lines = ['[浏览器上下文]'];
  if (ctx.url) lines.push('页面地址：' + String(ctx.url).slice(0, 500));
  if (ctx.title) lines.push('页面标题：' + String(ctx.title).slice(0, 300));
  if (ctx.selectionUrl) lines.push('选中文字所在链接：' + String(ctx.selectionUrl).slice(0, 500));
  if (ctx.selection) lines.push('用户选中的文字：\n' + truncateText(ctx.selection, MAX_SELECTION_CHARS));
  if (ctx.linkTitle) lines.push('选中链接页面标题：' + String(ctx.linkTitle).slice(0, 300));
  if (ctx.linkText) lines.push('选中链接正文：\n' + truncateText(ctx.linkText, MAX_PAGE_CHARS));
  if (ctx.linkTextError) lines.push('（选中链接正文读取失败：' + String(ctx.linkTextError).slice(0, 200) + '）');
  if (o.pdfPage) lines.push('（PDF 文档当前第 ' + o.pdfPage + ' 页' + (o.pdfPages ? '，共 ' + o.pdfPages + ' 页' : '') + '）');
  if (o.pdfNote) lines.push('（' + String(o.pdfNote).slice(0, 200) + '）');
  if (o.pageTextError) lines.push('（当前页面正文读取失败：' + String(o.pageTextError).slice(0, 200) + '）');
  if (o.pageText) lines.push('当前页面正文：\n' + truncateText(o.pageText, MAX_PAGE_CHARS));
  if (Array.isArray(o.pdfContext)) {
    for (const c of o.pdfContext) {
      if (!c || !c.text) continue;
      lines.push('相邻第 ' + c.page + ' 页正文：\n' + truncateText(c.text, 4000));
    }
  }
  if (lines.length === 1) return '';
  return lines.join('\n') + '\n\n';
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 模型回答 → 安全 HTML。
 * 关键：marked 的 html renderer 直接丢弃模型输出的原始 HTML，只保留 Markdown 生成的标签；
 * 链接/图片再过一次协议白名单，防止 javascript: 与 data:text/html 注入。
 */
function renderMarkdownSafe(source) {
  const renderer = new marked.Renderer();
  renderer.html = () => '';
  renderer.link = (href, title, text) => {
    const raw = String(href || '');
    let url = safeHttpUrl(raw);
    if (!url && (/^mailto:[^"'\s]+$/i.test(raw) || raw.startsWith('#'))) url = raw;
    if (!url) return escapeHtml(text || '');
    const t = title ? ' title="' + escapeHtml(title) + '"' : '';
    return '<a href="' + escapeHtml(url) + '"' + t +
      ' target="_blank" rel="noopener noreferrer">' + text + '</a>';
  };
  renderer.image = (href, title, text) => {
    const raw = String(href || '');
    const url = safeHttpUrl(raw) ||
      (/^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(raw) ? raw : '');
    if (!url) return escapeHtml(text || '');
    return '<img src="' + escapeHtml(url) + '" alt="' + escapeHtml(text || '') + '">';
  };
  marked.setOptions({ gfm: true, breaks: false });
  const html = marked.parse(String(source || ''), { renderer });
  // 纵深防御：marked 自身不生成 on* 属性，这里兜底清掉任何漏网的事件处理器。
  return html
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '');
}

module.exports = {
  DEFAULT_CONFIG,
  PRESETS,
  SYSTEM_PROMPT,
  TOOL_DEFINITIONS,
  ALLOWED_TOOLS,
  allToolDefinitions,
  buildSystemPrompt,
  extractWebToolCalls,
  scanJsonObjects,
  buildWebToolPrompt,
  formatWebToolResults,
  WEB_TOOL_BLOCK_LANG,
  TOOL_RISK,
  TOOL_APPROVAL_TIMEOUT_MS,
  toolNeedsApproval,
  describeToolAction,
  makeApprovalRequest,
  validateApprovalResponse,
  MAX_SELECTION_CHARS,
  MAX_PAGE_CHARS,
  MAX_MESSAGE_CHARS,
  MAX_HISTORY_MESSAGES,
  MAX_TOOL_ROUNDS,
  safeHttpUrl,
  validateWebInteractCode,
  isWebInteractHostAllowed,
  truncateText,
  buildRoundLimitWrapPrompt,
  splitSSE,
  eventToDelta,
  accumulateToolCalls,
  finalizeToolCalls,
  parseToolArguments,
  maskApiKey,
  validateConfigPatch,
  formatContextBlock,
  escapeHtml,
  renderMarkdownSafe
};
