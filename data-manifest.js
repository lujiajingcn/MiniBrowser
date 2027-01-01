'use strict';

/**
 * 核心数据清单：自动备份（auto-backup.js）与 WebDAV 同步（webdav-sync.js）共用的唯一事实来源。
 *
 * 以前两边各自维护一份「哪些数据要备份 / 哪些数据要同步」的清单，已经出现过漂移：
 * webdav-sync.js 头注释漏写笔记、设置面板文案漏写笔记/单词本/知识库标签。
 * 现在两边的数据范围都从本文件派生，新增一类核心数据时只改这里。
 *
 * 纯数据 + 纯函数，无 Electron 依赖，可在 Node 下直接单测。
 *
 * 每项字段：
 *   id       数据集标识（备份与同步共用）
 *   label    中文名
 *   backup   备份写法（ZIP 内路径）：
 *     { kind: 'dir',       zipDir, dirKey }                  目录内全部 *.json
 *     { kind: 'file',      zipName, dirKey, fileName }       单个文件
 *     { kind: 'storeFile', zipName, storeKey }               user-store 整文件
 *     { kind: 'settings',  zipName }                         settings.json
 *   sync     null 表示仅备份、不参与同步；否则：
 *     { kind: 'json',  remote, merge, storeKey }              user-store 整文件 JSON
 *     { kind: 'json',  remote, merge, dirKey, fileName }      普通单文件 JSON
 *     { kind: 'doc',   remoteDir, prefix, accept, merge, dirKey }  按 docKey 分文件
 *     { kind: 'clips', remoteDir, prefix, dirKey }            文字收藏（按文件名集合）
 *   dirKey 与两边的目录表对应：clips / annotations / progress / notes / wordbook / kb
 */

const CORE_DATASETS = [
  {
    id: 'bookmarks',
    label: '书签',
    backup: { kind: 'storeFile', zipName: 'bookmarks.json', storeKey: 'bookmarks' },
    sync: { kind: 'json', remote: 'bookmarks.json', storeKey: 'bookmarks', merge: 'mergeBookmarks' }
  },
  {
    id: 'history',
    label: '历史记录',
    backup: { kind: 'storeFile', zipName: 'history.json', storeKey: 'history' },
    sync: { kind: 'json', remote: 'history.json', storeKey: 'history', merge: 'mergeHistory' }
  },
  {
    id: 'ui-settings',
    label: '界面设置',
    backup: { kind: 'storeFile', zipName: 'ui-settings.json', storeKey: 'uiSettings' },
    sync: { kind: 'json', remote: 'ui-settings.json', storeKey: 'uiSettings', merge: 'mergeUiSettings' }
  },
  {
    id: 'wordbook',
    label: '单词本',
    backup: { kind: 'dir', zipDir: 'WordBook', dirKey: 'wordbook' },
    sync: { kind: 'json', remote: 'wordbook.json', dirKey: 'wordbook', fileName: 'wordbook.json', merge: 'mergeWordbook' }
  },
  {
    id: 'kb-meta',
    label: '知识库标签',
    backup: { kind: 'file', zipName: 'KnowledgeBase/meta.json', dirKey: 'kb', fileName: 'meta.json' },
    sync: { kind: 'json', remote: 'kb-meta.json', dirKey: 'kb', fileName: 'meta.json', merge: 'mergeKbMeta' }
  },
  {
    id: 'annotations',
    label: '文档标注',
    backup: { kind: 'dir', zipDir: 'Annotations', dirKey: 'annotations' },
    sync: {
      kind: 'doc', remoteDir: 'annotations', prefix: 'annotations~',
      accept: /^[0-9a-f]{24}\.json$/i, merge: 'mergeAnnotationsDoc', dirKey: 'annotations'
    }
  },
  {
    id: 'progress',
    label: '阅读进度',
    backup: { kind: 'dir', zipDir: 'ReadingProgress', dirKey: 'progress' },
    sync: {
      kind: 'doc', remoteDir: 'progress', prefix: 'progress~',
      accept: /^[0-9a-f]{24}\.json$/i, merge: 'mergeProgress', dirKey: 'progress'
    }
  },
  {
    id: 'notes',
    label: '笔记',
    backup: { kind: 'dir', zipDir: 'Notes', dirKey: 'notes' },
    sync: {
      kind: 'doc', remoteDir: 'notes', prefix: 'notes~',
      accept: /^\d{8}-\d{6}-[0-9a-f]{6}\.json$/i, merge: 'mergeNote', dirKey: 'notes'
    }
  },
  {
    id: 'clips',
    label: '文字收藏',
    backup: { kind: 'dir', zipDir: 'TextClips', dirKey: 'clips' },
    sync: { kind: 'clips', remoteDir: 'clips', prefix: 'clips~', dirKey: 'clips' }
  },
  {
    id: 'settings',
    label: '设置',
    backup: { kind: 'settings', zipName: 'settings.json' },
    // settings.json 含本机路径（备份目录、ffmpeg 路径）与 WebDAV 配置，跨设备同步会互相污染，
    // 因此只进备份、不参与同步。这是与自动备份的唯一范围差异。
    sync: null
  }
];

/** 参与自动备份的数据集（全部核心数据）。 */
function backupDatasets() {
  return CORE_DATASETS.filter((d) => !!d.backup);
}

/** 参与 WebDAV 同步的数据集（settings.json 除外）。 */
function syncDatasets() {
  return CORE_DATASETS.filter((d) => !!d.sync);
}

/** 只备份、不同步的数据集（目前只有 settings）。 */
function backupOnlyDatasets() {
  return CORE_DATASETS.filter((d) => !!d.backup && !d.sync);
}

function getDataset(id) {
  return CORE_DATASETS.find((d) => d.id === id) || null;
}

module.exports = {
  CORE_DATASETS,
  backupDatasets,
  syncDatasets,
  backupOnlyDatasets,
  getDataset
};
