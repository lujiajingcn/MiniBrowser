'use strict';

/**
 * GitHub DNS 劫持修复（仅作用于 MiniBrowser 自身的 Chromium 网络栈）
 *
 * 【背景】
 * 本机 DNS 会把 github.com 劫持到非官方 IP（实测 57.155.223.240 / 20.247.166.64，
 * 均为腾讯云香港段）。这些 IP 返回的页面有时是 GitHub 的
 * "Access to this site has been restricted." 风控页，有时直接超时。
 * 命令行工具（git/curl）可以用 --resolve / curloptResolve 绕过，但 Electron
 * 不读那套机制，直接用系统 DNS，所以 MiniBrowser 里打不开 github.com。
 *
 * 【做法】
 * 启动时检测 github.com 的 DNS 解析结果：
 *   - 若解析到官方 IP 段 → 不干预（DNS 正常，避免误伤）。
 *   - 若解析到非官方 IP → 生成 Chromium 的 --host-resolver-rules 参数，
 *     把 github.com 强制映射到官方 IP，绕过被劫持的系统 DNS。
 *
 * 【开关】
 *   MB_GITHUB_DNS_FIX=0   关闭本修复（默认开启）
 *   MB_GITHUB_IP=1.2.3.4  自定义强制映射的 IP（默认 140.82.112.3）
 *
 * 只精确映射 github.com 主域，不影响 api.github.com / githubusercontent.com
 * 等其它域名（实测这些域名当前解析正常）。
 */

const dns = require('node:dns');

const HOST = 'github.com';
const DEFAULT_OFFICIAL_IP = '140.82.112.3';

/**
 * 判断一个 IP 是否落在 GitHub 官方地址段内。
 * 官方段（2026-12 实测可用）：
 *   140.82.112.0/20  → 140.82.112.x ~ 140.82.127.x
 *   20.205.243.0/24  → 20.205.243.x
 *   192.30.255.0/24  → 192.30.255.x（旧段，仍属 GitHub）
 */
function isOfficialIp(ip) {
  if (typeof ip !== 'string') return false;
  return /^140\.82\.(11[2-9]|12[0-7])\./.test(ip) ||
    /^20\.205\.243\./.test(ip) ||
    /^192\.30\.25[56]\./.test(ip);
}

function resolve4(host) {
  return new Promise((resolve) => {
    dns.resolve4(host, { ttl: false }, (err, addresses) => {
      if (err || !Array.isArray(addresses) || !addresses.length) return resolve([]);
      resolve(addresses);
    });
  });
}

/** 本修复是否被显式关闭。 */
function isDisabled() {
  const v = String(process.env.MB_GITHUB_DNS_FIX || '').toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no';
}

/**
 * 生成需要追加给 Electron 的命令行参数。
 * @returns {Promise<string[]>} 需要时返回 ['--host-resolver-rules=MAP github.com <ip>']，否则返回 []
 */
async function buildHostResolverArgs() {
  if (isDisabled()) return [];

  const ips = await resolve4(HOST);
  // DNS 解析失败/无结果时不擅自改写，交给 Chromium 自己处理。
  if (!ips.length) return [];

  // 只要有一个解析结果落在非官方段，就视为被劫持。
  const hijacked = ips.some((ip) => !isOfficialIp(ip));
  if (!hijacked) return [];

  const forced = String(process.env.MB_GITHUB_IP || '').trim() || DEFAULT_OFFICIAL_IP;
  return [`--host-resolver-rules=MAP ${HOST} ${forced}`];
}

module.exports = { buildHostResolverArgs, isOfficialIp, isDisabled, HOST, DEFAULT_OFFICIAL_IP };
