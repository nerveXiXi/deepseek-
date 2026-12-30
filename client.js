/**
 * Settings page for the anti-distortion library.
 * Tabs: search, praise words (query + add/edit/delete), categories (three
 * collapsible levels with term lists), and a read-only debug panel.
 */
window.__ModuleLoader__.load({
  id: 'dsh-anti-distortion-library',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { Component, Fragment, useCallback, useEffect, useMemo, useRef, useState } = React;
    const API = '/api/anti-distortion';
    const PAGE = 30;
    const PRAISE_PAGE = 40;
    const PLUGIN_VERSION = '1.6.4';
    const RELEASE_URL = 'https://github.com/nerveXiXi/deepseek-';

    // [render-opt] 轮询和切页时，接口返回的对象每次都是新引用，React 无法判断内容有没有变，
    // 于是无条件整页重渲染——表现就是「点开任何一页都顿一下」。这个比较让内容没变时保留旧引用，
    // React 直接跳过这次渲染。数据只有几 KB，比整页重算 DOM 便宜得多。
    const sameJson = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };

    async function readJson(res) {
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      return data;
    }
    // [net] 原来 fetch 既没超时也不能取消：向量服务卡住时按钮一直转圈，
    // 连点搜索还会让先发后到的旧结果盖掉新结果。统一走一层：
    // 超时 AbortController 真取消，外部 signal 用于「新查询作废旧查询」。
    async function request(path, opts = {}) {
      const { method = 'GET', body, timeout = 15000, signal } = opts;
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
      const onAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const init = { method, cache: 'no-store', signal: controller.signal };
        if (body !== undefined) {
          init.headers = { 'content-type': 'application/json' };
          init.body = JSON.stringify(body || {});
        }
        const res = await fetch(API + path, init);
        return await readJson(res);
      } catch (e) {
        if (e && e.name === 'AbortError') {
          const err = new Error(timedOut ? '请求超时（' + Math.round(timeout / 1000) + 's）' : '请求已取消');
          err.aborted = !timedOut;
          throw err;
        }
        throw e;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }
    const get = (path, opts) => request(path, { ...opts, method: 'GET', timeout: opts?.timeout || 10000 });
    const post = (path, body, opts) => request(path, { ...opts, method: 'POST', body, timeout: opts?.timeout || 15000 });

    const CSS = [
      '.adl-root{display:flex;flex-direction:column;gap:12px;padding:4px 2px 24px;min-width:0;font-size:13px}',
      '.adl-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.adl-title{font-size:15px;font-weight:650}',
      '.adl-sub{opacity:.6;font-size:12px}',
      '.adl-tabs{display:flex;gap:6px}',
      '.adl-tab{padding:6px 12px;border-radius:8px;border:1px solid transparent;background:transparent;color:inherit;font:inherit;font-size:12.5px;cursor:pointer;opacity:.65}',
      '.adl-tab:hover{background:rgba(127,127,127,.1);opacity:.9}',
      '.adl-tab.active{opacity:1;border-color:rgba(120,170,255,.45);background:rgba(120,170,255,.14);font-weight:600}',
      '.adl-search{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.adl-input,.adl-select{min-width:0;padding:7px 10px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;font:inherit;outline:none}',
      '.adl-input{flex:1;min-width:180px}',
      '.adl-input:focus,.adl-select:focus,.adl-area:focus{border-color:rgba(120,170,255,.8)}',
      '.adl-btn{padding:7px 12px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap}',
      '.adl-btn:hover{background:rgba(127,127,127,.12)}',
      '.adl-btn.primary{border-color:rgba(120,170,255,.75);background:rgba(120,170,255,.16)}',
      '.adl-btn.danger{border-color:rgba(255,110,110,.5);color:rgba(255,130,130,.95)}',
      '.adl-btn:disabled{opacity:.4;cursor:default}',
      '.adl-main{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(280px,.9fr);gap:12px;align-items:start}',
      '@media(max-width:800px){.adl-main{grid-template-columns:1fr}}',
      '.adl-list-head{display:flex;align-items:center;justify-content:space-between;padding:4px 2px 7px;font-size:11.5px;opacity:.8}',
      '.adl-list-head .adl-count{font-size:10.5px;opacity:.65}',
      '.adl-scope-summary{font-size:11px;opacity:.6;padding:2px 2px 7px}',
      // [feedback-stable] 预留一行保存状态的高度，空→“正在保存”→“成功/失败”不把整张列表上下顶。
      // 配色走DSH公开主题token；明暗主题下正文都用高对比label-primary，不靠红绿颜色单独表意。
      '.adl-scope-feedback{box-sizing:border-box;min-height:36px;margin:0 0 8px;padding:8px 10px;border:1px solid transparent;border-radius:8px;font-size:12px;line-height:18px}',
      '.adl-scope-feedback:not(:empty){position:sticky;top:6px;z-index:8;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-overlay);border-color:var(--dsw-alias-border-l2);box-shadow:0 4px 14px rgba(0,0,0,.22)}',
      '.adl-scope-feedback.ok:not(:empty){border-color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,var(--dsw-alias-bg-overlay))}',
      '.adl-scope-feedback.busy:not(:empty){border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-overlay)}',
      '.adl-scope-feedback.err:not(:empty){border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,var(--dsw-alias-bg-overlay))}',
      '.adl-list{border:1px solid rgba(127,127,127,.22);border-radius:10px;overflow:hidden;max-height:52vh;overflow-y:auto}',
      '.adl-row{display:flex;flex-direction:column;gap:2px;padding:9px 11px;border-bottom:1px solid rgba(127,127,127,.14);cursor:pointer}',
      '.adl-row:last-child{border-bottom:none}',
      '.adl-row:hover{background:rgba(127,127,127,.08)}',
      '.adl-row.active{background:rgba(120,170,255,.12)}',
      '.adl-name{font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.adl-badge{font-size:10.5px;font-weight:500;padding:1px 6px;border-radius:999px;border:1px solid rgba(120,170,255,.4);background:rgba(120,170,255,.12);opacity:.9}',
      '.adl-badge.custom{border-color:rgba(103,199,176,.55);background:rgba(103,199,176,.13)}',
      '.adl-badge.bulk{border-color:rgba(230,180,80,.55);background:rgba(230,180,80,.13)}',
      '.adl-path{font-size:11px;opacity:.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.adl-desc{font-size:12px;opacity:.72;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.adl-detail{border:1px solid rgba(127,127,127,.22);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:9px;min-height:160px;max-height:52vh;overflow:auto}',
      '.adl-detail-sticky{position:sticky;top:12px;align-self:start;min-width:0}',
      '.adl-h{font-size:14px;font-weight:650;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.adl-k{font-size:11px;opacity:.55;margin-bottom:2px}',
      '.adl-v{font-size:12.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word}',
      '.adl-empty{padding:22px 12px;text-align:center;opacity:.55;font-size:12.5px}',
      '.adl-note{padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.6;border:1px solid rgba(120,170,255,.28);background:rgba(120,170,255,.1)}',
      '.adl-note.err{border-color:rgba(255,110,110,.4);background:rgba(255,110,110,.1)}',
      '.adl-note.ok{border-color:rgba(103,199,176,.45);background:rgba(103,199,176,.1)}',
      '.adl-note.warn{border-color:rgba(230,180,80,.45);background:rgba(230,180,80,.1);display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}',
      '.adl-pager{display:flex;gap:10px;align-items:center;justify-content:center;font-size:12px;opacity:.8}',
      '.adl-tree{display:flex;flex-direction:column;gap:6px}',
      '.adl-cat{border:1px solid rgba(127,127,127,.2);border-radius:9px;padding:8px 10px;background:rgba(127,127,127,.04)}',
      '.adl-cat-head{display:flex;justify-content:space-between;gap:8px;font-weight:600;cursor:pointer;user-select:none}',
      '.adl-cat-sub{margin:6px 0 0 10px;display:flex;flex-direction:column;gap:4px;font-size:12px}',
      '.adl-leaf{display:flex;justify-content:space-between;gap:8px;padding:3px 5px;border-radius:6px;cursor:pointer}',
      '.adl-leaf:hover{background:rgba(127,127,127,.1)}',
      '.adl-leaf.active{background:rgba(120,170,255,.12)}',
      '.adl-count{opacity:.55;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.adl-term-list{margin:5px 0 0 12px;border-left:2px solid rgba(120,170,255,.25);padding-left:8px;display:flex;flex-direction:column;gap:2px;max-height:24vh;overflow-y:auto}',
      '.adl-term-btn{text-align:left;padding:4px 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;opacity:.88}',
      '.adl-term-btn:hover{background:rgba(127,127,127,.1)}',
      '.adl-pre{margin:0;padding:10px;border-radius:8px;border:1px solid rgba(127,127,127,.25);background:rgba(127,127,127,.06);font-size:11.5px;line-height:1.55;max-height:44vh;overflow:auto;white-space:pre-wrap;word-break:break-word;user-select:text}',
      '.adl-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}',
      '.adl-stat{padding:9px 11px;border-radius:9px;border:1px solid rgba(127,127,127,.2);background:rgba(127,127,127,.05)}',
      '.adl-stat b{display:block;font-size:17px;font-variant-numeric:tabular-nums}',
      '.adl-stat span{font-size:11.5px;opacity:.62}',
      '.adl-form{border:1px solid rgba(127,127,127,.24);border-radius:10px;padding:11px;display:flex;flex-direction:column;gap:8px;background:rgba(127,127,127,.04)}',
      '.adl-field{display:flex;flex-direction:column;gap:3px}',
      '.adl-field label{font-size:11.5px;opacity:.62}',
      '.adl-area{min-height:58px;resize:vertical;font:inherit;line-height:1.55;padding:7px 9px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;outline:none}',
      '.adl-form-actions{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}',
      '.adl-switches{display:flex;gap:14px;flex-wrap:wrap;align-items:center;padding:8px 10px;border-radius:9px;border:1px solid rgba(127,127,127,.2);background:rgba(127,127,127,.04);font-size:12px}',
      '.adl-scope-panel{border:1px solid rgba(127,127,127,.2);border-radius:10px;overflow:hidden;background:rgba(127,127,127,.03)}',
      '.adl-scope-head,.adl-session-row{display:grid;grid-template-columns:minmax(0,1fr) repeat(3,72px);gap:6px;align-items:center;padding:7px 10px}',
      '.adl-scope-head{font-size:11.5px;opacity:.6;border-bottom:1px solid rgba(127,127,127,.2);font-weight:600}',
      '.adl-workspace{border-bottom:1px solid rgba(127,127,127,.14)}',
      '.adl-workspace:last-child{border-bottom:none}',
      '.adl-workspace-head{display:grid;grid-template-columns:minmax(0,1fr) repeat(3,72px);align-items:center;gap:6px;padding:7px 10px;font-size:12px;font-weight:600;cursor:pointer;background:rgba(127,127,127,.05)}',
      '.adl-workspace-head>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.adl-mini-toggle.mixed{border-color:rgba(230,180,80,.55);background:rgba(230,180,80,.13)}',
      '.adl-square-toggle{width:22px;height:22px;padding:0;border-radius:5px;border:1px solid rgba(127,127,127,.45);background:transparent;cursor:pointer;justify-self:center;vertical-align:middle}',
      '.adl-square-toggle:hover{border-color:rgba(120,170,255,.8)}',
      '.adl-square-toggle.on{border-color:rgba(62,207,142,.9);background:rgba(62,207,142,.9)}',
      '.adl-square-toggle.mixed{border-color:rgba(62,207,142,.9);background:linear-gradient(135deg,rgba(62,207,142,.9) 50%,transparent 50%)}',
      '.adl-square-toggle:disabled{opacity:.35;cursor:default}',
      '.adl-scope-msg{padding:6px 10px;font-size:11.5px;opacity:.75;border-top:1px solid rgba(127,127,127,.12)}',
      '.adl-session-row{border-top:1px solid rgba(127,127,127,.1);font-size:12px}',
      '.adl-session-main{min-width:0}',
      '.adl-session-title{font-weight:600;min-width:0;display:flex;align-items:center;gap:6px}',
      '.adl-session-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // [lock-visible] 未锁用明暗主题的次要正文色描边+画图标（浅底5.8:1、深底更高）；
      // 已锁是实心警示金+深色图标（约8.6:1），另加高对比外框，不再靠 .6透明度的小灰图标。
      '.adl-lock{flex:0 0 28px;width:28px;height:28px;padding:0;border:1px solid var(--dsw-alias-label-secondary);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer;display:inline-flex;align-items:center;justify-content:center}',
      '.adl-lock:hover{border-color:var(--dsw-alias-label-primary);color:var(--dsw-alias-label-primary)}',
      '.adl-lock.locked{color:#1a1305;border-color:var(--dsw-alias-label-primary);background:var(--dsw-alias-state-warn-primary)}',
      '.adl-lock:disabled{opacity:.4;cursor:default}',
      '.adl-lock:focus-visible,.adl-btn:focus-visible,.adl-tab:focus-visible,.adl-square-toggle:focus-visible{outline:2px solid rgba(120,170,255,.85);outline-offset:2px}',
      '.adl-session-row.locked{background:rgba(230,180,80,.045);box-shadow:inset 3px 0 0 rgba(230,180,80,.55)}',
      '.adl-session-id{font-size:10.5px;opacity:.45;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.adl-mini-toggle{padding:5px 7px;border-radius:7px;border:1px solid rgba(255,110,110,.38);background:rgba(255,110,110,.08);color:inherit;font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}',
      '.adl-mini-toggle.on{border-color:rgba(103,199,176,.55);background:rgba(103,199,176,.14)}',
      '.adl-mini-toggle:disabled{opacity:.45;cursor:default}',
      '.adl-scope-global{border-bottom:1px solid rgba(127,127,127,.18);background:rgba(120,170,255,.05)}',
      '.adl-switch{display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none}',
      '.adl-switch input{width:15px;height:15px;cursor:pointer}',
      '.adl-switch-state{opacity:.55;font-size:11.5px}',
      '.adl-switch-msg{font-size:11.5px;opacity:.7}',
      '.adl-stance-mode{display:flex;align-items:center;justify-content:center;gap:12px;padding:10px 12px;border-radius:10px;border:1px solid rgba(120,170,255,.3);background:rgba(120,170,255,.07);font-size:12px;font-weight:600}',
      '.adl-stance-mode .label{opacity:.7;font-weight:500}',
      '.adl-stance-mode .label.active{opacity:1;color:rgba(120,170,255,1)}',
      '.adl-stance-switch{width:48px;height:26px;padding:0;border-radius:999px;border:1px solid rgba(127,127,127,.4);background:rgba(127,127,127,.15);position:relative;cursor:pointer;transition:background .22s ease,border-color .22s ease}',
      '.adl-stance-switch .knob{position:absolute;top:2px;left:3px;width:20px;height:20px;border-radius:50%;background:rgba(120,170,255,.95);box-shadow:0 1px 4px rgba(0,0,0,.25);transition:transform .22s ease}',
      '.adl-stance-switch.on{background:rgba(62,207,142,.24);border-color:rgba(62,207,142,.55)}',
      '.adl-stance-switch.on .knob{transform:translateX(20px)}',
      '.adl-stance-panel{border:1px solid rgba(127,127,127,.24);border-radius:10px;overflow:hidden;background:rgba(127,127,127,.035)}',
      '.adl-stance-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;cursor:pointer;user-select:none;font-size:12px;font-weight:600}',
      '.adl-stance-head:hover{background:rgba(127,127,127,.08)}',
      '.adl-stance-list{border-top:1px solid rgba(127,127,127,.16)}',
      '.adl-stance-row{display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid rgba(127,127,127,.12);font-size:12px;cursor:pointer}',
      '.adl-stance-row:last-child{border-bottom:none}',
      '.adl-stance-row:hover{background:rgba(127,127,127,.08)}',
      '.adl-stance-row.active{background:rgba(120,170,255,.14)}',
      '.adl-stance-row .name{font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.adl-stance-row .tag{font-size:10.5px;opacity:.55;white-space:nowrap}',
      '.adl-stance-add{display:flex;align-items:center;justify-content:center;width:100%;padding:8px;border:0;border-top:1px solid rgba(127,127,127,.16);background:rgba(127,127,127,.04);color:inherit;font:inherit;font-size:18px;line-height:1;cursor:pointer;opacity:.72}',
      '.adl-stance-add:hover{opacity:1;background:rgba(120,170,255,.1)}',
      '.adl-stance-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.adl-stance-form{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid rgba(127,127,127,.22);border-radius:10px;background:rgba(127,127,127,.04)}',
      '.adl-stance-body{display:flex;flex-direction:column;gap:8px}',
      '.adl-stance-form{width:100%;min-height:340px}',
      '.adl-about{display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid rgba(127,127,127,.22);border-radius:10px;background:rgba(127,127,127,.04);max-width:760px}',
      '.adl-about-intro{display:flex;flex-direction:column;gap:2px;font-size:13px;line-height:1.7;padding:2px 0 10px;border-bottom:1px solid rgba(127,127,127,.16)}',
      '.adl-about-row{display:flex;gap:12px;align-items:flex-start;font-size:13px;line-height:1.6}',
      '.adl-about-label{width:76px;flex:0 0 76px;opacity:.55}',
      '.adl-about-value{min-width:0;word-break:break-all}',
      '.adl-about a{color:rgba(120,170,255,.95);text-decoration:none}',
      '.adl-about a:hover{text-decoration:underline}',

      '.adl-stance-form .adl-field{width:100%}',
      '.adl-stance-form .adl-input{height:36px;width:100%;box-sizing:border-box;font-size:13px}',
      '.adl-stance-form .adl-area{width:100%;min-height:320px;height:46vh;max-height:58vh;resize:vertical;box-sizing:border-box;font-size:13px;line-height:1.7;padding:10px 12px}',
      '.adl-stance-body .adl-pre{min-height:300px;max-height:52vh}',


      '.adl-foot{font-size:11.5px;opacity:.5;text-align:center;padding-top:2px}',
    ].join('\n');

    function ErrorBoundary(props) { return h(BoundaryInner, props); }
    class BoundaryInner extends Component {
      constructor(props) { super(props); this.state = { error: null }; }
      static getDerivedStateFromError(error) { return { error }; }
      componentDidCatch(error) { console.error('[anti-distortion-library] settings render failed', error); }
      render() {
        if (this.state.error) {
          return h('div', { className: 'adl-root' },
            h('div', { className: 'adl-note err' }, '设置页渲染失败：' + String(this.state.error?.message || this.state.error)));
        }
        return this.props.children;
      }
    }

    function Detail(props) {
      const item = props.item;
      if (!item) return h('div', { className: 'adl-detail' }, h('div', { className: 'adl-empty' }, '点左边词条看详情'));
      const p = Array.isArray(item.categoryPath) ? item.categoryPath : [];
      return h('div', { className: 'adl-detail' },
        h('div', { className: 'adl-h' }, item.term,
          item.praise ? h('span', { className: 'adl-badge' }, '夸赞词') : null,
          item.libraryCustom ? h('span', { className: 'adl-badge custom' }, '总库自定义') : null,
          item.bulk ? h('span', { className: 'adl-badge' }, '组合词') : null),
        h('div', { className: 'adl-path' }, p.join(' / ')),
        h('div', null, h('div', { className: 'adl-k' }, '旧主流含义'), h('div', { className: 'adl-v' }, item.pre2012 || '—')),
        h('div', null, h('div', { className: 'adl-k' }, '近年曲解'), h('div', { className: 'adl-v' }, item.distorted || '—')),
        h('div', null, h('div', { className: 'adl-k' }, '用法校准'), h('div', { className: 'adl-v' }, item.guard || '—')),
        Array.isArray(item.aliases) && item.aliases.length
          ? h('div', null, h('div', { className: 'adl-k' }, '别名'), h('div', { className: 'adl-v' }, item.aliases.join('、')))
          : null,
        props.onEdit || props.onDelete
          ? h('div', { className: 'adl-form-actions' },
            props.onEdit ? h('button', { className: 'adl-btn', onClick: () => props.onEdit(item) }, '编辑') : null,
            props.onDelete ? h('button', { className: 'adl-btn danger', onClick: () => props.onDelete(item) }, '删除') : null,
          )
          : null,
      );
    }

    function LockIcon({ locked }) {
  return h('svg', { viewBox: '0 0 20 20', width: 16, height: 16, 'aria-hidden': 'true' },
    h('rect', { x: 4, y: 9, width: 12, height: 8, rx: 2, fill: 'currentColor' }),
    h('path', { d: locked ? 'M6 9V6a4 4 0 0 1 8 0v3' : 'M6 9V6a4 4 0 0 1 7-2.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
  );
}

function ToggleSquare(props) {
      const state = props.state === 'on' || props.state === 'mixed' ? props.state : 'off';
      return h('button', {
        type: 'button',
        className: 'adl-square-toggle' + (state === 'on' ? ' on' : '') + (state === 'mixed' ? ' mixed' : ''),
        disabled: props.disabled,
        title: props.title || '',
        'aria-label': props.title || '',
        'aria-pressed': state === 'on',
        onClick: props.onClick,
      });
    }

    function CategoryNode(props) {
      const [open, setOpen] = useState(props.level < 2);
      const node = props.node;
      const pathArr = props.path;
      const level = props.level;
      const isLeaf = level === 2;
      const key = pathArr.join('/');
      const terms = props.terms[key] || [];
      const loading = props.loadingPath === key;
      const active = props.activePath === key;
      function toggle() {
        const next = !open;
        setOpen(next);
        if (next && isLeaf) props.onLeaf(pathArr);
      }
      return h('div', { className: 'adl-cat' },
        h('div', { className: 'adl-cat-head', onClick: toggle },
          h('span', null, (open ? '▾ ' : '▸ ') + node.name),
          h('span', { className: 'adl-count' }, node.count),
        ),
        open ? h(Fragment, null,
          !isLeaf && Array.isArray(node.children)
            ? h('div', { className: 'adl-cat-sub' }, node.children.map((child) => h(CategoryNode, {
              key: child.name,
              node: child,
              path: pathArr.concat(child.name),
              level: level + 1,
              terms: props.terms,
              loadingPath: props.loadingPath,
              activePath: props.activePath,
              onLeaf: props.onLeaf,
              onTerm: props.onTerm,
            })))
            : null,
          isLeaf ? h('div', { className: 'adl-term-list' },
            loading ? h('div', { className: 'adl-empty' }, '读词…') :
              terms.length
                ? terms.map((t) => h('button', {
                  key: t.term,
                  className: 'adl-term-btn',
                  onClick: (e) => { e.stopPropagation(); props.onTerm(t.term, t); },
                }, t.term))
                : h('div', { className: 'adl-empty' }, '这一级还没有词'),
          ) : null,
        ) : null,
      );
    }

    function PraiseForm(props) {
      const f = props.form;
      const set = (k, v) => props.onChange({ ...f, [k]: v });
      return h('div', { className: 'adl-form' },
        h('div', { className: 'adl-h' }, (props.editing ? '编辑' : '新增') + (props.kind === 'library' ? '总库词条' : '夸赞词')),
        h('div', { className: 'adl-field' }, h('label', null, '词'), h('input', {
          className: 'adl-input', value: f.term, onChange: (e) => set('term', e.target.value), placeholder: '例如：贤惠',
        })),
        h('div', { className: 'adl-field' }, h('label', null, '三级分类（用 / 分隔）'), h('input', {
          className: 'adl-input', value: f.categoryPath, onChange: (e) => set('categoryPath', e.target.value), placeholder: PATH_HINT, title: PATH_HINT,
        })),
        h('div', { className: 'adl-field' }, h('label', null, '旧主流含义'), h('textarea', {
          className: 'adl-area', value: f.pre2012, onChange: (e) => set('pre2012', e.target.value), placeholder: '温和、善良、会持家……',
        })),
        h('div', { className: 'adl-field' }, h('label', null, '近年曲解（可选）'), h('textarea', {
          className: 'adl-area', value: f.distorted, onChange: (e) => set('distorted', e.target.value),
        })),
        h('div', { className: 'adl-field' }, h('label', null, '用法校准（可选）'), h('textarea', {
          className: 'adl-area', value: f.guard, onChange: (e) => set('guard', e.target.value),
        })),
        h('div', { className: 'adl-field' }, h('label', null, '别名（逗号分隔，可选）'), h('input', {
          className: 'adl-input', value: f.aliases, onChange: (e) => set('aliases', e.target.value),
        })),
        props.msg ? h('div', { className: 'adl-note ' + (props.msgKind === 'err' ? 'err' : 'ok') }, props.msg) : null,
        h('div', { className: 'adl-form-actions' },
          props.editing ? h('button', { className: 'adl-btn danger', disabled: props.busy, onClick: props.onDelete }, '删除') : null,
          h('button', { className: 'adl-btn', disabled: props.busy, onClick: props.onCancel }, '取消'),
          h('button', { className: 'adl-btn primary', disabled: props.busy, onClick: props.onSave }, props.busy ? '保存中…' : '保存'),
        ),
      );
    }

    // [path] 三级分类在表单里是一条字符串。分隔符固定成「空格 / 空格」：
    // 分类名本身就可能带斜杠（「家庭/亲属」），按裸斜杠拆会把一条分类悄悄拆成四条，
    // 保存时再被服务端补成「其他/自定义/新增」——用户看到的是分类莫名其妙被搬走。
    const PATH_HINT = '三级分类，用「空格 / 空格」分隔，例如：夸赞/评价 / 人品性格 / 夸赞词';
    function splitCategoryPath(value) {
      return String(value || '')
        .split(/\s+\/\s+/)
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 3);
    }

    function Section() {
      const [tab, setTab] = useState('search');
      const [q, setQ] = useState('');
      const [category, setCategory] = useState('');
      const [items, setItems] = useState([]);
      const [total, setTotal] = useState(0);
      const [offset, setOffset] = useState(0);
      const [selected, setSelected] = useState(null);
      const [stats, setStats] = useState(null);
      const [envInfo, setEnvInfo] = useState(null);
      const [cats, setCats] = useState([]);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [debugQ, setDebugQ] = useState('贤惠');
      const [debugResult, setDebugResult] = useState(null);
      const [debugBusy, setDebugBusy] = useState(false);
      const [praiseQ, setPraiseQ] = useState('');
      const [praiseItems, setPraiseItems] = useState([]);
      // [pager] 夸赞词一次渲染 395 行会把整个设置页拖慢，按 40 条分页。
      const [praisePage, setPraisePage] = useState(0);
      const [praiseForm, setPraiseForm] = useState(null);
      const [praiseEditing, setPraiseEditing] = useState(false);
      const [praiseBusy, setPraiseBusy] = useState(false);
      const [praiseMsg, setPraiseMsg] = useState('');
      const [praiseMsgKind, setPraiseMsgKind] = useState('ok');
      const [libForm, setLibForm] = useState(null);
      const [libEditing, setLibEditing] = useState(false);
      const [libBusy, setLibBusy] = useState(false);
      const [libMsg, setLibMsg] = useState('');
      const [libMsgKind, setLibMsgKind] = useState('ok');
      const [leafTerms, setLeafTerms] = useState({});
      const [treeEpoch, setTreeEpoch] = useState(0); // [leaf-refresh] 写后清空叶子缓存时重建树，避免已展开叶子停在空列表
      const [leafLoading, setLeafLoading] = useState('');
      const [activePath, setActivePath] = useState('');
      const [globalSwitches, setGlobalSwitches] = useState({ stance: false, library: false, praise: false });
      const [sessionSwitches, setSessionSwitches] = useState({});
      const [switchBusy, setSwitchBusy] = useState(false);
      const [switchMsg, setSwitchMsg] = useState('');
      const [workspaces, setWorkspaces] = useState([]);
      const [openWorkspaces, setOpenWorkspaces] = useState({});
      const [locks, setLocks] = useState({});
      const [sessionFilter, setSessionFilter] = useState('');
      const listSeq = useRef(0);
      const scopeWriteRef = useRef(false);   // [scope-serial] 同步闸：state更新前的快速连点也不能并发改开关/锁定
      const switchDocSeq = useRef(0);   // [stale-read] 晚到的开关 GET 不得盖掉已完成的写入或新一次读取
      const sessionsSeq = useRef(0);
      const praiseSeq = useRef(0);
      const stanceSeq = useRef(0);
      const statsSeq = useRef(0);
      const lastListKey = useRef('');   // [render-opt] 同一个搜索条件只打一次接口，来回切页不重复请求
      const titleAsked = useRef(new Set());
      const detailSeq = useRef(0);
      const semanticAbort = useRef(null);
      const [stanceData, setStanceData] = useState(null);
      const [stanceBusy, setStanceBusy] = useState(false);
      const [stanceOpen, setStanceOpen] = useState(false);
      const [stanceEditing, setStanceEditing] = useState(null);
      const [stanceMsg, setStanceMsg] = useState('');

      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') setSelected(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, []);

      const loadList = useCallback(async (query, cat, off) => {
        const seq = ++listSeq.current;
        setBusy(true); setError('');
        try {
          const d = await get('/list?q=' + encodeURIComponent(query) + '&category=' + encodeURIComponent(cat) + '&limit=' + PAGE + '&offset=' + off);
          if (seq !== listSeq.current) return false;
          const nextItems = d.items || [];
          setItems((prev) => (sameJson(prev, nextItems) ? prev : nextItems));
          setTotal((prev) => (prev === (d.total || 0) ? prev : (d.total || 0)));
          setOffset((prev) => (prev === (off || 0) ? prev : (off || 0)));
          return true;
        } catch (e) { if (seq === listSeq.current) setError('读取词库失败：' + e.message); return false; }
        finally { if (seq === listSeq.current) setBusy(false); }
      }, []);

      async function loadSemantic() {
        const term = String(q || '').trim();
        if (!term) { setError('先输入要语义检索的词'); return; }
        const seq = ++listSeq.current;
        if (semanticAbort.current) semanticAbort.current.abort();
        const controller = new AbortController();
        semanticAbort.current = controller;
        setBusy(true); setError('');
        try {
          const d = await get('/semantic?q=' + encodeURIComponent(term), { signal: controller.signal, timeout: 20000 });
          if (seq !== listSeq.current) return;
          setItems(d.items || []);
          setTotal(d.total || 0);
          setOffset(0);
          if (d.degraded === 'keyword') setError('本地向量服务不可用，已降级为关键词检索');
          else if (!d.total) setError('语义没有命中；可改用关键词搜索');
        } catch (e) {
          if (e && e.aborted) return;
          if (seq === listSeq.current) setError('语义查询失败：' + e.message);
        } finally { if (seq === listSeq.current) setBusy(false); }
      }

      const loadStance = useCallback(async () => {
        const seq = ++stanceSeq.current;
        setStanceBusy(true);
        try {
          const d = await get('/stance');
          if (seq === stanceSeq.current) setStanceData(d);
        } catch (e) { if (seq === stanceSeq.current) setError('读取立场失败：' + e.message); }
        finally { if (seq === stanceSeq.current) setStanceBusy(false); }
      }, []);

      async function switchStanceMode() {
        const cur = stanceData?.mode === 'global' ? 'global' : 'topic';
        const next = cur === 'global' ? 'topic' : 'global';
        setStanceMsg('');
        stanceSeq.current++; // 作废切换前发出的读取；乐观状态先保留到 POST 完成后的新读取
        setStanceData((prev) => prev ? { ...prev, mode: next } : prev);
        try {
          await post('/stance/mode', { mode: next });
          await loadStance();
          setStanceMsg(next === 'global' ? '已切换：全局注入' : '已切换：按话题注入');
        } catch (e) {
          setStanceMsg('切换失败：' + e.message);
          await loadStance();
        }
      }

      async function selectStance(id) {
        if (!id || id === stanceData?.selectedId) return;
        const item = (stanceData?.stances || []).find((s) => s.id === id);
        if (!item) return;
        setStanceMsg('');
        stanceSeq.current++;
        setStanceData((prev) => prev ? { ...prev, selectedId: id, id: item.id, name: item.name, text: item.text } : prev);
        try {
          await post('/stance/select', { id });
          await loadStance();
          setStanceMsg('已切换到「' + item.name + '」');
        } catch (e) {
          setStanceMsg('切换失败：' + e.message);
          await loadStance();
        }
      }

      async function createStance() {
        setStanceMsg('');
        // [draft] 原来点「＋」立刻在服务端建一条空立场，用户点取消就留下一个孤儿条目，
        // 攒几次列表里全是「请输入文本」。改成纯本地草稿，第一次保存时才真正创建。
        setStanceOpen(true);
        setStanceEditing({ id: '', name: '新立场', text: '', builtin: false, isNew: true });
        setStanceMsg('写好后点保存即创建');
      }

      async function copyStance(s) {
        if (!s) return;
        try {
          await navigator.clipboard.writeText(String(s.text || ''));
          setStanceMsg('已复制「' + s.name + '」的内容');
        } catch (e) {
          setStanceMsg('复制失败，请手动选中文本复制');
        }
      }

      function editStance(s) {
        if (!s) return;
        if (s.builtin) { copyStance(s); return; }
        setStanceEditing({ id: s.id, name: s.name, text: s.text, builtin: s.builtin === true });
        setStanceMsg('');
      }

      async function saveStance() {
        if (!stanceEditing) return;
        setStanceMsg('');
        try {
          if (!stanceEditing.id) {
            const d = await post('/stance/create', { name: stanceEditing.name || '新立场', text: stanceEditing.text || '' });
            await loadStance();
            setStanceEditing(null);
            setStanceMsg('立场已创建并立即生效');
            return;
          }
          await post('/stance/save', { id: stanceEditing.id, name: stanceEditing.name, text: stanceEditing.text });
          await loadStance();
          setStanceEditing(null);
          setStanceMsg('立场已保存并立即生效');
        } catch (e) { setStanceMsg('保存失败：' + e.message); }
      }

      async function deleteStance(s) {
        if (!s || s.builtin) return;
        if (!window.confirm('删除立场「' + s.name + '」？')) return;
        setStanceMsg('');
        try {
          await post('/stance/delete', { id: s.id });
          await loadStance();
          if (stanceEditing?.id === s.id) setStanceEditing(null);
          setStanceMsg('已删除');
        } catch (e) { setStanceMsg('删除失败：' + e.message); }
      }

      const loadSessions = useCallback(async () => {
        const seq = ++sessionsSeq.current;
        try {
          const d = await get('/sessions');
          if (seq !== sessionsSeq.current) return;
          // [shape] 渲染层直接读 w.sessions.length：服务端某个工作区缺这个字段就整页白屏。
          const nextWs = (d.workspaces || []).map((w) => ({
            ...w,
            sessions: Array.isArray(w.sessions) ? w.sessions : [],
            allSessions: Array.isArray(w.allSessions) ? w.allSessions : (Array.isArray(w.sessions) ? w.sessions : []),
          }));
          setWorkspaces((prev) => (sameJson(prev, nextWs) ? prev : nextWs));
          const ids = [];
          for (const w of d.workspaces || []) for (const s of w.sessions || []) ids.push(String(s.id));
          const missing = [...new Set(ids)].filter((id) => !titleAsked.current.has(id)).slice(0, 200);
          if (!missing.length) return;
          const titles = await get('/titles?ids=' + encodeURIComponent(missing.join(',')));
          if (seq !== sessionsSeq.current) return;
          const map = titles?.titles || {};
          for (const id of missing) if (map[id]) titleAsked.current.add(id);
          if (Object.keys(map).length) {
            setWorkspaces((prev) => prev.map((w) => ({
              ...w,
              sessions: (w.sessions || []).map((s) => (map[s.id] ? { ...s, title: map[s.id] } : s)),
            })));
          }
        } catch {}
      }, []);

      const loadSwitchDoc = useCallback(async (force = false) => {
        if (scopeWriteRef.current && !force) return;
        const seq = ++switchDocSeq.current;
        try {
          const d = await get('/switches');
          if (seq !== switchDocSeq.current) return;
          const nextGlobal = d.global || d.switches || { stance: false, library: false, praise: false };
          setGlobalSwitches((prev) => (sameJson(prev, nextGlobal) ? prev : nextGlobal));
          if (d.sessions) setSessionSwitches((prev) => (sameJson(prev, d.sessions) ? prev : d.sessions));
          if (d.locks) setLocks((prev) => (sameJson(prev, d.locks) ? prev : d.locks));
        } catch {}
      }, []);

      const loadPraise = useCallback(async (query) => {
        const seq = ++praiseSeq.current;
        try {
          const d = await get('/praise?q=' + encodeURIComponent(query || ''));
          if (seq !== praiseSeq.current) return;
          const nextPraise = d.items || [];
          setPraiseItems((prev) => (sameJson(prev, nextPraise) ? prev : nextPraise));
          // [page-clamp] 删掉最后一页最后一条后不能留在越界空页。
          setPraisePage((prev) => Math.min(prev, Math.max(0, Math.ceil(nextPraise.length / PRAISE_PAGE) - 1)));
        } catch (e) { if (seq === praiseSeq.current) setError('读取夸赞词失败：' + e.message); }
      }, []);

      useEffect(() => {
        refreshStats().then((d) => { if (!d) setError('读取状态失败'); });
        get('/env').then(setEnvInfo).catch(() => {});   // [portable] 自检失败不挡页面
        loadPraise('');
        loadSessions();
        loadSwitchDoc();
      }, [loadList, loadPraise, loadSessions, loadSwitchDoc]);

      useEffect(() => {
        // [render-opt] 立场正文 6600 多字，来回切页每次重拉既慢又让页面闪。
        // 有数据就复用，改动操作（切换/保存/删除）里会主动重拉。
        if (tab === 'stance' && !stanceData) loadStance();
      }, [tab, stanceData, loadStance]);

      useEffect(() => {
        if (tab !== 'search') return undefined;
        // [render-opt] 原来是每次切回「查询」都重新打一遍 /list，条件根本没变。
        // 现在同一组 q+category 只查一次；改条件或点搜索会重置这个标记。
        const key = q + '|' + category;
        if (lastListKey.current === key) return undefined;
        const timer = setTimeout(() => {
          loadList(q, category, 0).then((ok) => { if (ok) lastListKey.current = key; });
        }, 120);
        return () => clearTimeout(timer);
      }, [q, category, tab, loadList]);

      useEffect(() => {
        if (tab !== 'praise') return undefined;
        const timer = setTimeout(() => { loadPraise(praiseQ); }, 220);
        return () => clearTimeout(timer);
      }, [praiseQ, tab, loadPraise]);

      // [render-opt] 这个轮询原来是全局的、每 3 秒一次，两个请求各自 setState，
      // 于是不管你在「查询」「立场」还是「关于」，整页每 3 秒都要重渲染一遍——
      // 立场页那 6600 字的 <pre> 和查询页的列表都要跟着重算，这就是卡顿的主因。
      // 会话/开关状态只有「启用」页要看，其它页不需要跟。
      useEffect(() => {
        if (tab !== 'scope') return undefined;
        const timer = setInterval(() => {
          loadSessions();
          loadSwitchDoc();
        }, 8000);
        return () => clearInterval(timer);
      }, [tab, loadSessions, loadSwitchDoc]);

      async function openTerm(term, fallback) {
        const seq = ++detailSeq.current;
        if (fallback) setSelected(fallback);
        try {
          const d = await get('/get?term=' + encodeURIComponent(term));
          if (seq === detailSeq.current) setSelected(d.item || null);
        } catch (e) {
          if (seq === detailSeq.current) setError('读取词条失败：' + e.message);
        }
      }

      async function openLeaf(pathArr) {
        const key = pathArr.join('/');
        setActivePath(key);
        if (leafTerms[key]) return;
        setLeafLoading(key);
        try {
          const d = await get('/category?path=' + encodeURIComponent(JSON.stringify(pathArr)));
          setLeafTerms((prev) => ({ ...prev, [key]: d.items || [] }));
        } catch (e) { setError('读取分类失败：' + e.message); }
        finally { setLeafLoading(''); }
      }

      async function refreshStats() {
        const seq = ++statsSeq.current;
        try {
          const d = await get('/state');
          if (seq !== statsSeq.current) return null;
          setStats(d);
          setCats(d.categories || []);
          return d;
        } catch { return null; }
      }

      function effectiveFor(id) {
        return { ...globalSwitches, ...(sessionSwitches[id] || {}) };
      }

      function beginScopeWrite(notice) {
        if (scopeWriteRef.current) return false;
        scopeWriteRef.current = true;
        // 同步作废写入前已发出的 GET：轮询旧值即使晚到也不能把成功的新开关盖回去。
        switchDocSeq.current++;
        setSwitchBusy(true);
        setSwitchMsg(notice || '正在保存…');
        return true;
      }

      function endScopeWrite() {
        scopeWriteRef.current = false;
        setSwitchBusy(false);
      }

      async function persistSwitches(scopeValue, sessionId, next, extra) {
        if (!beginScopeWrite()) return;
        try {
          const d = await postSwitch({ scope: scopeValue, sessionId: sessionId || '', switches: next, ...(extra || {}) });
          setGlobalSwitches(d.global || d.switches || globalSwitches);
          if (d.sessions) setSessionSwitches(d.sessions);
          setSwitchMsg('已更新，桥接最迟约 2 秒后生效');
        } catch (e) {
          setSwitchMsg('切换失败：' + e.message);
          await loadSwitchDoc(true);
        } finally { endScopeWrite(); }
      }

      function allSessions() {
        return workspaces.flatMap((w) => w.sessions || []);
      }

      function optionMasterState(option) {
        const rows = allSessions().filter((s) => !locks[s.id]);
        if (!rows.length) return globalSwitches[option] ? 'on' : 'off';
        const on = rows.filter((s) => effectiveFor(s.id)[option]).length;
        return on === rows.length ? 'on' : on === 0 ? 'off' : 'mixed';
      }

      function workspaceOptionState(w, option) {
        const rows = (w.allSessions || w.sessions || []).filter((s) => !locks[s.id]);
        if (!rows.length) return 'empty';
        const on = rows.filter((s) => effectiveFor(s.id)[option]).length;
        return on === rows.length ? 'on' : on === 0 ? 'off' : 'mixed';
      }

      async function postSwitch(body) {
        return post('/switches', body, { timeout: 15000 });
      }

      // [dead] applyOptionToSessions 已删除：它按会话逐个 POST，50 个会话就是 50 次写盘；
      // 批量改走 toggleWorkspaceOption 的 workspaceOption 一次请求。

      async function toggleOptionMaster(option) {
        if (!beginScopeWrite()) return;
        const state = optionMasterState(option);
        const value = state !== 'on';
        const rows = allSessions();
        const ids = rows.filter((s) => !locks[s.id]).map((s) => s.id);
        const nextGlobal = { ...globalSwitches, [option]: value };
        setGlobalSwitches(nextGlobal);
        setSessionSwitches((prev) => {
          const next = { ...prev };
          for (const id of ids) next[id] = { ...effectiveFor(id), [option]: value };
          return next;
        });
        try {
          const d = await postSwitch({ scope: 'option', option, value });
          if (d.global) setGlobalSwitches(d.global);
          if (d.sessions) setSessionSwitches(d.sessions);
          setSwitchMsg(ids.length < rows.length ? '已更新全部未锁定会话；锁定会话已跳过' : '已更新全部会话，桥接约 2 秒后生效');
        } catch (e) {
          setSwitchMsg('切换失败：' + e.message);
          await loadSwitchDoc(true);
        } finally { endScopeWrite(); }
      }

      async function toggleWorkspaceOption(w, option) {
        if (!beginScopeWrite()) return;
        const state = workspaceOptionState(w, option);
        const value = state !== 'on';
        const allIds = (w.allSessions || w.sessions || []).map((s) => s.id);
        const ids = allIds.filter((id) => !locks[id]);
        setSessionSwitches((prev) => {
          const next = { ...prev };
          for (const id of ids) next[id] = { ...effectiveFor(id), [option]: value };
          return next;
        });
        try {
          const d = await postSwitch({ scope: 'workspaceOption', sessionIds: allIds, option, value });
          if (d.global) setGlobalSwitches(d.global);
          if (d.sessions) setSessionSwitches(d.sessions);
          setSwitchMsg(ids.length < allIds.length ? '已更新当前工作区的未锁定会话；锁定会话已跳过' : '已更新当前工作区，桥接约 2 秒后生效');
        } catch (e) {
          setSwitchMsg('切换失败：' + e.message);
          await loadSwitchDoc(true);
        } finally { endScopeWrite(); }
      }

      async function toggleSession(id, key) {
        if (scopeWriteRef.current) return;
        const current = effectiveFor(id);
        const next = { ...current, [key]: !current[key] };
        setSessionSwitches((prev) => ({ ...prev, [id]: next }));
        await persistSwitches(id, id, next);
      }

      async function setAll(on) {
        if (scopeWriteRef.current) return;
        const next = { stance: on, library: on, praise: on };
        setGlobalSwitches(next);
        setSessionSwitches((prev) => {
          const kept = {};
          for (const [id, value] of Object.entries(prev)) if (locks[id]) kept[id] = value;
          return kept;
        });
        // [no-future] 走 sessionsOnly：只改现有会话，不写 global，
        // 否则「全开所有」会让此后每个新会话都默认开着。
        // 必须把完整会话列表带上——没改过的会话不在后端 sessions 里。
        await persistSwitches('sessionsOnly', '', next, { sessionIds: allSessions().map((s) => s.id) });
      }

      async function toggleLock(id) {
        if (!beginScopeWrite('正在保存锁定状态…')) return;
        const value = !locks[id];
        setLocks((prev) => ({ ...prev, [id]: value }));
        try {
          const d = await postSwitch({ scope: 'lock', sessionId: id, value });
          if (d.locks) setLocks(d.locks);
          if (d.sessions) setSessionSwitches(d.sessions);
          setSwitchMsg(value ? '已锁定：批量开关不会再改这个会话' : '已解锁');
        } catch (e) {
          setSwitchMsg('锁定切换失败：' + e.message);
          await loadSwitchDoc(true);
        } finally { endScopeWrite(); }
      }

      async function runDebug() {
        setDebugBusy(true); setError('');
        try { setDebugResult(await get('/debug?q=' + encodeURIComponent(debugQ) + '&category=' + encodeURIComponent(category))); }
        catch (e) { setError('调试失败：' + e.message); }
        finally { setDebugBusy(false); }
      }

      function openNewPraise() {
        setPraiseEditing(false);
        setPraiseMsg('');
        setPraiseForm({ oldTerm: '', term: '', categoryPath: '夸赞/评价 / 自定义 / 夸赞词', pre2012: '', distorted: '', guard: '', aliases: '' });
      }
      function openEditPraise(item) {
        setPraiseEditing(true);
        setPraiseMsg('');
        setPraiseForm({
          oldTerm: item.term, term: item.term,
          categoryPath: (item.categoryPath || []).join(' / '),
          pre2012: item.pre2012 || '', distorted: item.distorted || '', guard: item.guard || '',
          aliases: (item.aliases || []).join('，'),
        });
      }
      async function savePraise() {
        if (!praiseForm) return;
        setPraiseBusy(true); setPraiseMsg('');
        try {
          await post('/praise/save', {
            oldTerm: praiseForm.oldTerm,
            term: praiseForm.term,
            categoryPath: splitCategoryPath(praiseForm.categoryPath),
            pre2012: praiseForm.pre2012,
            distorted: praiseForm.distorted,
            guard: praiseForm.guard,
            aliases: praiseForm.aliases,
          });
          setPraiseMsgKind('ok'); setPraiseMsg('已保存');
          await loadPraise(praiseQ);
          await afterWrite();
          setPraiseEditing(false);
          setPraiseForm(null);
        } catch (e) { setPraiseMsgKind('err'); setPraiseMsg('保存失败：' + e.message); }
        finally { setPraiseBusy(false); }
      }
      async function deletePraise() {
        if (!praiseForm) return;
        if (!window.confirm(`删除夸赞词「${praiseForm.oldTerm}」？`)) return;
        setPraiseBusy(true); setPraiseMsg('');
        try {
          await post('/praise/delete', { term: praiseForm.oldTerm });
          setPraiseMsgKind('ok'); setPraiseMsg('已删除');
          await loadPraise(praiseQ);
          await afterWrite();
          setPraiseForm(null); setPraiseEditing(false);
        } catch (e) { setPraiseMsgKind('err'); setPraiseMsg('删除失败：' + e.message); }
        finally { setPraiseBusy(false); }
      }

      function openNewLibrary() {
        setLibForm({ oldTerm: '', term: '', categoryPath: '其他 / 自定义 / 新增', pre2012: '', distorted: '', guard: '', aliases: '', praise: false });
        setLibEditing(false); setLibMsg(''); setLibMsgKind('ok');
      }
      function openEditLibrary(item) {
        setLibForm({
          oldTerm: item.term, term: item.term,
          categoryPath: (item.categoryPath || []).join(' / '),
          pre2012: item.pre2012 || '', distorted: item.distorted || '', guard: item.guard || '',
          aliases: (item.aliases || []).join('，'), praise: item.praise === true,
        });
        setLibEditing(true); setLibMsg(''); setLibMsgKind('ok');
      }
      async function saveLibrary() {
        if (!libForm) return;
        if (!String(libForm.term || '').trim() || !String(libForm.pre2012 || '').trim()) {
          setLibMsgKind('err'); setLibMsg('词和旧主流含义不能为空'); return;
        }
        setLibBusy(true); setLibMsg('');
        try {
          const body = {
            oldTerm: libForm.oldTerm, term: libForm.term,
            categoryPath: splitCategoryPath(libForm.categoryPath),
            pre2012: libForm.pre2012, distorted: libForm.distorted, guard: libForm.guard, aliases: libForm.aliases,
          };
          await post(libForm.praise ? '/praise/save' : '/library/save', body);
          setLibMsgKind('ok'); setLibMsg('已保存');
          if (libForm.praise) await loadPraise(praiseQ);
          await afterWrite();
          setLibForm(null); setLibEditing(false);
        } catch (e) { setLibMsgKind('err'); setLibMsg('保存失败：' + e.message); }
        finally { setLibBusy(false); }
      }
      async function deleteLibraryItem(item) {
        if (!item) return;
        // [edit-delete] 从编辑表单点删除时传进来的是 libForm（term 是刚改过的新名字），
        // 真正该删的是 oldTerm。以前直接删 item.term，于是删掉一个不存在的词、原词还在。
        const target = String(item.oldTerm || item.term || '').trim();
        if (!target) { setError('缺词名'); return; }
        const praise = item.praise === true;
        const why = praise ? '夸赞词' : '总库词条';
        if (!window.confirm('删除' + why + '「' + target + '」？')) return;
        try {
          await post(praise ? '/praise/delete' : '/library/delete', { term: target });
          setSelected(null);
          if (praise) { setPraiseForm(null); setPraiseEditing(false); }
          else { setLibForm(null); setLibEditing(false); }
          await afterWrite();
          if (praise) await loadPraise(praiseQ);
        } catch (e) { setError('删除失败：' + e.message); }
      }

      async function afterWrite() {
        // [cache] 分类树的叶子缓存和统计数字都是按旧词库算的：改完不失效，
        // 刚保存的词在「分类」页里看不到，统计还停在旧数字。
        setLeafTerms({}); setTreeEpoch((n) => n + 1);
        setActivePath('');
        const d = await refreshStats();
        let off = offset;
        const totalNow = Number(d?.meta?.total);
        if (Number.isFinite(totalNow) && totalNow >= 0 && off > 0 && off >= totalNow) off = Math.max(0, Math.floor((Math.max(1, totalNow) - 1) / PAGE) * PAGE);
        if (off !== offset) setOffset(off);
        await loadList(q, category, off);
      }

      const topCats = useMemo(() => (cats || []).map((c) => c.name), [cats]);
      const filteredWorkspaces = useMemo(() => {
        const q = sessionFilter.trim().toLowerCase();
        if (!q) return workspaces;
        return workspaces.map((w) => {
          const workspaceHit = String(w.title || '').toLowerCase().includes(q) || String(w.path || '').toLowerCase().includes(q);
          const rows = (w.sessions || []).filter((s) => workspaceHit || String(s.title || '').toLowerCase().includes(q) || String(s.id || '').toLowerCase().includes(q));
          return { ...w, sessions: rows, allSessions: w.sessions || [] };
        }).filter((w) => w.sessions.length || String(w.title || '').toLowerCase().includes(q));
      }, [workspaces, sessionFilter]);
      const switchDefs = [['stance', '立场'], ['library', '抗曲解总库'], ['praise', '夸赞词库']];
      // [feedback-kind] 红只给真失败，等待保存用中性提示；空串不占视觉但保留一行高度防跳。
      const switchClass = switchMsg.includes('失败') ? ' err' : switchMsg.startsWith('正在保存') ? ' busy' : switchMsg ? ' ok' : '';


      return h('div', { className: 'adl-root' },
        h('div', { className: 'adl-top' },
          h('div', { className: 'adl-title' }, '抗女拳曲解库'),
          h('div', { className: 'adl-sub' }, stats ? `${stats.meta.total} 条 · 夸赞词 ${stats.meta.praise} · 组合词 ${stats.meta.bulk}` : '读取中…'),
          h('div', { className: 'adl-note' }, '写入权限：仅插件窗口内操作可新增、修改、删除；外部 API、脚本和其它插件均为只读。'),
          h('div', { className: 'adl-tabs', role: 'tablist' },
            [['search', '查询'], ['scope', '启用'], ['praise', '夸赞词'], ['categories', '分类'], ['stance', '立场'], ['debug', '调试'], ['about', '关于']].map(([k, label]) =>
              h('button', { key: k, role: 'tab', 'aria-selected': tab === k, className: 'adl-tab' + (tab === k ? ' active' : ''), onClick: () => setTab(k) }, label)),
          ),
        ),
        tab === 'scope' ? h(Fragment, null,
          h('div', { className: 'adl-note' }, '内容优先级：立场 > 夸赞词 > 总库。开关优先级：单会话 > 工作区 > 全部。本插件只提供判断依据与词义校准，不含任何人格、口气或说话方式设定。🔒 锁定后的会话不会被批量开关覆盖。'),
          h('div', { className: 'adl-search', style: { marginBottom: '8px' } },
            h('input', { className: 'adl-input', value: sessionFilter, placeholder: '筛选工作区/会话标题或 ID', onChange: (e) => setSessionFilter(e.target.value) }),
          ),
          h('div', { className: 'adl-scope-summary' }, `${filteredWorkspaces.length} 个工作区 · ${filteredWorkspaces.reduce((n, w) => n + (w.sessions || []).length, 0)} 个会话 · ${Object.keys(locks).filter((id) => locks[id]).length} 个锁定`),
          h('div', { className: 'adl-scope-feedback' + switchClass, role: 'status', 'aria-live': 'polite' }, switchMsg || ''),
          h('div', { className: 'adl-scope-panel' },
          h('div', { className: 'adl-scope-head' },
            h('div', null, '工作区 / 会话'),
            switchDefs.map(([k, label]) => h('div', { key: k }, label)),
          ),
          h('div', { className: 'adl-session-row adl-scope-global' },
            h('div', null, h('div', { className: 'adl-session-title' }, '全部会话总开关'), h('div', { className: 'adl-session-id' }, '三个选项各自管全部；改全局并清掉该项的会话覆盖')),
            switchDefs.map(([k, label]) => h(ToggleSquare, {
              key: k,
              state: optionMasterState(k),
              disabled: switchBusy,
              onClick: () => toggleOptionMaster(k),
              title: label + '总开关：全部会话',
            })),
          ),
          filteredWorkspaces.map((w) => {
            const open = openWorkspaces[w.id] !== false;
            return h('div', { key: w.id, className: 'adl-workspace' },
              h('div', {
                className: 'adl-workspace-head',
                onClick: () => setOpenWorkspaces((prev) => ({ ...prev, [w.id]: !open })),
                title: w.path || '',
              },
                h('span', null, (open ? '▾ ' : '▸ ') + (w.title || w.path || '工作区') + '（' + w.sessions.length + ((w.allSessions || []).length > w.sessions.length ? '/' + (w.allSessions || []).length : '') + '）'),
                switchDefs.map(([k, label]) => h(ToggleSquare, {
                  key: k,
                  state: workspaceOptionState(w, k),
                  disabled: switchBusy || !(w.sessions || []).length || !(w.allSessions || w.sessions || []).some((s) => !locks[s.id]),
                  onClick: (e) => { e.stopPropagation(); toggleWorkspaceOption(w, k); },
                  title: '本工作区 ' + label + ' 总开关',
                })),
              ),
              open ? w.sessions.map((s) => {
                const eff = effectiveFor(s.id);
                return h('div', { key: s.id, className: 'adl-session-row' + (locks[s.id] ? ' locked' : '') },
                  h('div', { className: 'adl-session-main' },
                    h('div', { className: 'adl-session-title' },
                      h('span', { className: 'adl-session-name', title: s.title || s.id }, s.title || s.id),
                      h('button', {
                        type: 'button', className: 'adl-lock' + (locks[s.id] ? ' locked' : ''),
                        disabled: switchBusy,
                        onClick: () => toggleLock(s.id),
                        title: locks[s.id] ? '已锁定：批量开关跳过本会话；点击解锁' : '未锁定：点击锁定，防止被批量开关覆盖',
                        // [lock-a11y] 动作+会话名作为稳定可访问名称；状态另由 aria-pressed 表达，读屏能分辨44行。
                        'aria-label': '锁定会话：' + (s.title || s.id),
                        'aria-pressed': locks[s.id] ? 'true' : 'false',
                      }, h(LockIcon, { locked: !!locks[s.id] })),
                    ),
                    h('div', { className: 'adl-session-id' }, s.id),
                  ),
                  switchDefs.map(([k, label]) => h(ToggleSquare, {
                    key: k,
                    state: eff[k] ? 'on' : 'off',
                    disabled: switchBusy,
                    onClick: () => toggleSession(s.id, k),
                    title: label + '：' + (eff[k] ? '开' : '关'),
                  })),
                );
              }) : null,
            );
          }),
          !filteredWorkspaces.length ? h('div', { className: 'adl-empty' }, sessionFilter ? '没有匹配的工作区或会话，换个关键词试试' : '还没有可见会话') : null,
          // [all-off] 全关是**默认且期望**的状态：这个插件本来就只有少数会话要用。
          // 以前这里写「以为插件坏了」还配一个「全部开启」按钮，等于在劝人把所有会话都打开，
          // 而一点它就写 global，此后新建的每个会话都默认全开——用户还得逐个去关。
          // 现在只说清楚状态和正确用法，不再推一键全开。
          (!globalSwitches.stance && !globalSwitches.library && !globalSwitches.praise) ? h('div', { className: 'adl-note warn' },
            h('span', null, '三个开关全关（默认状态）：不向任何会话注入。需要哪个会话，就在下面那一行单独点亮；新会话永远默认关闭。'),
          ) : null,
          h('div', { className: 'adl-switches' },
            // [no-future] 只开现有会话，不改 global，新建会话仍默认关。
            h('button', { className: 'adl-btn', disabled: switchBusy, title: '只影响当前已有会话，不会让以后的新会话默认开启', onClick: () => setAll(true) }, '全部开启（仅现有会话）'),
            h('button', { className: 'adl-btn', disabled: switchBusy, onClick: () => setAll(false) }, '全部取消'),
          ),
        ),
      ) : null,
        error ? h('div', { className: 'adl-note err' }, error) : null,

        tab === 'search' ? h(Fragment, null,
          h('div', { className: 'adl-search' },
            h('input', {
              className: 'adl-input', autoFocus: true, value: q, placeholder: '搜词、别名或关键词，例如：贤惠 / 婚姻财产 / 女性就业',
              onChange: (e) => setQ(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') loadList(q, category, 0); },
            }),
            h('select', { className: 'adl-select', value: category, onChange: (e) => setCategory(e.target.value) },
              h('option', { value: '' }, '全部分类'),
              topCats.map((c) => h('option', { key: c, value: c }, c)),
            ),
            h('button', { className: 'adl-btn', disabled: busy || !String(q || '').trim(), onClick: loadSemantic, title: '调用本地向量服务做语义检索' }, '语义查'),
            h('button', { className: 'adl-btn', onClick: openNewLibrary }, '＋ 新增词条'),
          ),
          h('div', { className: 'adl-list-head' },
            h('span', null, q ? `“${q}” 的结果` : '全部词条'),
            h('span', { className: 'adl-count' }, busy ? '搜索中…' : `${total} 条`),
          ),
          h('div', { className: 'adl-main' },
            h('div', null,
              h('div', { className: 'adl-list' },
                items.length ? items.map((it) => h('div', {
                  key: it.term, className: 'adl-row' + (selected?.term === it.term ? ' active' : ''), onClick: () => openTerm(it.term, it),
                },
                  h('div', { className: 'adl-name' }, it.term, it.praise ? h('span', { className: 'adl-badge' }, '夸赞') : null, it.libraryCustom ? h('span', { className: 'adl-badge custom' }, '改') : null, it.bulk ? h('span', { className: 'adl-badge bulk' }, '组合') : null),
                  h('div', { className: 'adl-path' }, (it.categoryPath || []).join(' / ')),
                  h('div', { className: 'adl-desc' }, it.pre2012),
                )) : h('div', { className: 'adl-empty' }, busy ? '搜索中…' : (q ? `没有匹配「${q}」的词条，换个词或点语义查试试` : '词库为空')),
              ),
              h('div', { className: 'adl-pager' },
                h('button', { className: 'adl-btn', disabled: busy || offset <= 0, onClick: () => loadList(q, category, Math.max(0, offset - PAGE)) }, '上一页'),
                h('span', null, `${total ? offset + 1 : 0}–${Math.min(offset + PAGE, total)} / ${total}`),
                h('button', { className: 'adl-btn', disabled: busy || offset + PAGE >= total, onClick: () => loadList(q, category, offset + PAGE) }, '下一页'),
              ),
            ),
            libForm ? h(PraiseForm, {
              form: libForm, editing: libEditing, kind: 'library', busy: libBusy, msg: libMsg, msgKind: libMsgKind,
              onChange: setLibForm, onSave: saveLibrary, onDelete: () => deleteLibraryItem(libForm), onCancel: () => { setLibForm(null); setLibEditing(false); },
            }) : h(Detail, { item: selected, onEdit: openEditLibrary, onDelete: deleteLibraryItem }),
          ),
        ) : null,

        tab === 'praise' ? h(Fragment, null,
          h('div', { className: 'adl-search' },
            h('input', { className: 'adl-input', autoFocus: true, value: praiseQ, placeholder: '实时搜夸赞词、别名或含义', onChange: (e) => { setPraiseQ(e.target.value); setPraisePage(0); } }),
            h('button', { className: 'adl-btn', onClick: openNewPraise }, '＋ 新增'),
          ),
          h('div', { className: 'adl-list-head' },
            h('span', null, praiseQ ? `“${praiseQ}” 的夸赞词` : '全部夸赞词'),
            h('span', { className: 'adl-count' }, `${praiseItems.length} 条`),
          ),
          h('div', { className: 'adl-main' },
            h('div', null,
              h('div', { className: 'adl-list' },
                praiseItems.length ? praiseItems.slice(praisePage * PRAISE_PAGE, praisePage * PRAISE_PAGE + PRAISE_PAGE).map((it) => h('div', {
                  key: it.term, className: 'adl-row', onClick: () => openEditPraise(it),
                },
                  h('div', { className: 'adl-name' }, it.term, it.custom ? h('span', { className: 'adl-badge custom' }, '自定义') : h('span', { className: 'adl-badge' }, '夸赞')),
                  h('div', { className: 'adl-path' }, (it.categoryPath || []).join(' / ')),
                  h('div', { className: 'adl-desc' }, it.pre2012),
                )) : h('div', { className: 'adl-empty' }, '夸赞词为空'),
              ),
              h('div', { className: 'adl-pager' },
                h('button', { className: 'adl-btn', disabled: praisePage <= 0, onClick: () => setPraisePage((p) => Math.max(0, p - 1)) }, '上一页'),
                h('span', null, `${praiseItems.length ? praisePage * PRAISE_PAGE + 1 : 0}–${Math.min((praisePage + 1) * PRAISE_PAGE, praiseItems.length)} / ${praiseItems.length}`),
                h('button', { className: 'adl-btn', disabled: (praisePage + 1) * PRAISE_PAGE >= praiseItems.length, onClick: () => setPraisePage((p) => p + 1) }, '下一页'),
              ),
            ),
            praiseForm ? h(PraiseForm, {
              form: praiseForm, editing: praiseEditing, busy: praiseBusy, msg: praiseMsg, msgKind: praiseMsgKind,
              onChange: setPraiseForm, onSave: savePraise, onDelete: deletePraise, onCancel: () => { setPraiseForm(null); setPraiseEditing(false); },
            }) : h('div', { className: 'adl-detail' }, h('div', { className: 'adl-empty' }, '点左边夸赞词编辑，或右上角新增')),
          ),
        ) : null,

        tab === 'categories' ? h(Fragment, null,
          h('div', { className: 'adl-note' }, '三级分类都可以折叠；点第三级会展开词条，点词条看详情。'),
          h('div', { className: 'adl-main' },
            h('div', { className: 'adl-tree' }, (cats || []).map((a) => h(CategoryNode, {
              key: treeEpoch + ':' + a.name, node: a, path: [a.name], level: 0,
              terms: leafTerms, loadingPath: leafLoading, activePath,
              onLeaf: openLeaf, onTerm: openTerm,
            }))),
            h('div', { className: 'adl-detail-sticky' }, h(Detail, { item: selected })),
          ),
        ) : null,

        tab === 'stance' ? h(Fragment, null,
          h('div', { className: 'adl-stance-mode' },
            h('span', { className: 'label' + ((stanceData?.mode || 'topic') === 'topic' ? ' active' : '') }, '按话题注入'),
            h('button', {
              className: 'adl-stance-switch' + ((stanceData?.mode || 'topic') === 'global' ? ' on' : ''),
              title: '切换按话题注入 / 全局注入',
              'aria-label': '切换立场注入方式',
              'aria-pressed': (stanceData?.mode || 'topic') === 'global',
              onClick: switchStanceMode,
            }, h('span', { className: 'knob' })),
            h('span', { className: 'label' + ((stanceData?.mode || 'topic') === 'global' ? ' active' : '') }, '全局注入'),
          ),
          h('div', { className: 'adl-sub' }, '只改变立场注入；抗曲解总库、夸赞词仍按话题默认注入。'),
          stanceMsg ? h('div', { className: 'adl-note' + (stanceMsg.includes('失败') ? ' err' : ' ok') }, stanceMsg) : null,
          // [render-opt] 只有第一次进来才显示「读立场…」；已经读过就直接渲染，
      // 来回切页不会闪一下空白再出内容。
      (stanceBusy && !stanceData) ? h('div', { className: 'adl-empty' }, '读立场…') : h(Fragment, null,
            h('div', { className: 'adl-stance-panel' },
              h('div', { className: 'adl-stance-head', onClick: () => setStanceOpen((v) => !v) },
                h('span', null, '可选立场（' + ((stanceData?.stances || []).length) + '）'),
                h('span', { className: 'adl-sub' }, (stanceData?.stances || []).find((s) => s.id === stanceData?.selectedId)?.name || '平权', ' ', stanceOpen ? '▾' : '▸'),
              ),
              stanceOpen ? h('div', { className: 'adl-stance-list' },
                ((stanceData?.stances || [])).map((s) => h('div', {
                  key: s.id,
                  className: 'adl-stance-row' + (s.id === stanceData?.selectedId ? ' active' : ''),
                  onClick: () => selectStance(s.id),
                },
                  h('span', { className: 'name' }, s.name || '未命名立场'),
                  h('span', { className: 'tag' }, s.builtin ? '默认 · 不可删除' : '自定义'),
                  h('div', { className: 'adl-stance-actions' },
                    s.builtin
                      ? h('button', { className: 'adl-btn', onClick: (e) => { e.stopPropagation(); copyStance(s); } }, '复制')
                      : h('button', { className: 'adl-btn', onClick: (e) => { e.stopPropagation(); editStance(s); } }, '编辑'),
                    s.builtin ? null : h('button', { className: 'adl-btn danger', onClick: (e) => { e.stopPropagation(); deleteStance(s); } }, '删除'),
                  ),
                )),
              ) : null,
              h('button', { className: 'adl-stance-add', title: '新建立场', 'aria-label': '新建立场', onClick: createStance }, '＋'),
            ),
            stanceEditing ? h('div', { className: 'adl-stance-form' },
              h('div', { className: 'adl-field' },
                h('label', null, '立场名字'),
                h('input', {
                  className: 'adl-input',
                  value: stanceEditing.name,
                  disabled: stanceEditing.builtin === true,
                  onChange: (e) => setStanceEditing((prev) => prev ? { ...prev, name: e.target.value } : prev),
                  placeholder: '请输入文本',
                }),
              ),
              h('div', { className: 'adl-field' },
                h('label', null, '立场内容'),
                h('textarea', {
                  className: 'adl-area',
                  rows: 18,
                  value: stanceEditing.text,
                  onChange: (e) => setStanceEditing((prev) => prev ? { ...prev, text: e.target.value } : prev),
                  placeholder: '写这个立场的内容……',
                }),
              ),
              h('div', { className: 'adl-form-actions' },
                h('button', { className: 'adl-btn primary', onClick: saveStance }, '保存'),
                h('button', { className: 'adl-btn', onClick: () => setStanceEditing(null) }, '取消'),
              ),
            ) : h('div', { className: 'adl-stance-body' },
              h('div', { className: 'adl-stance-actions' },
                h('span', { className: 'adl-sub' }, '当前：' + ((stanceData?.stances || []).find((s) => s.id === stanceData?.selectedId)?.name || '平权')),
                h('button', { className: 'adl-btn', onClick: () => { const s = (stanceData?.stances || []).find((x) => x.id === stanceData?.selectedId); if (s?.builtin) copyStance(s); else editStance(s); } }, ((stanceData?.stances || []).find((x) => x.id === stanceData?.selectedId)?.builtin) ? '复制' : '编辑'),
              ),
              stanceData?.text ? h('pre', { className: 'adl-pre' }, stanceData.text) : h('div', { className: 'adl-empty' }, '这个立场还没有内容'),
            ),
          ),
        ) : null,

        tab === 'about' ? h('div', { className: 'adl-about' },
          h('div', { className: 'adl-about-intro' },
            h('div', null, '词义校准：按旧主流含义理解容易被近年话术曲解的词汇。'),
            h('div', null, '夸赞识别：夸赞词默认按夸奖接，不先防御、不背定义。'),
            h('div', null, '立场注入：支持按话题或全局注入，默认平权，可管理自定义立场。'),
            h('div', null, '词库与立场管理：查询、新增、编辑、删除。'),
          ),
          envInfo ? h('div', { className: 'adl-about-env' },
            h('div', { className: 'adl-about-row' },
              h('span', { className: 'adl-about-label' }, '环境自检'),
              h('span', { className: 'adl-about-value' }, envInfo.ready + ' / ' + envInfo.total + ' 就绪'),
            ),
            ...(envInfo.items || []).map((it) => h('div', { className: 'adl-about-row', key: it.k },
              h('span', { className: 'adl-about-label' }, it.k),
              h('span', { className: 'adl-about-value', style: it.ok ? undefined : { opacity: 0.55 } }, it.v),
            )),
            h('div', { className: 'adl-about-row' }, h('span', { className: 'adl-about-label' }, '开关状态'), h('span', { className: 'adl-about-value' }, envInfo.switchesOn + (envInfo.switchesOn === '全关' ? '（到「开关」页打开）' : ''))),
            h('div', { className: 'adl-about-row' }, h('span', { className: 'adl-about-label' }, '立场来源'), h('span', { className: 'adl-about-value' }, envInfo.stanceSource)),
          ) : null,
          h('div', { className: 'adl-about-row' }, h('span', { className: 'adl-about-label' }, '版本'), h('span', { className: 'adl-about-value' }, (envInfo && envInfo.version) || PLUGIN_VERSION)),
          h('div', { className: 'adl-about-row' }, h('span', { className: 'adl-about-label' }, '作者'), h('span', { className: 'adl-about-value' }, '社会主义人民')),
          h('div', { className: 'adl-about-row' }, h('span', { className: 'adl-about-label' }, '交流群'), h('span', { className: 'adl-about-value' }, '473929335')),
          h('div', { className: 'adl-about-row' }, h('span', { className: 'adl-about-label' }, '新版本获取链接'), h('a', { href: RELEASE_URL, target: '_blank', rel: 'noreferrer noopener', className: 'adl-about-value' }, RELEASE_URL)),
        ) : null,

        tab === 'debug' ? h(Fragment, null,
          h('div', { className: 'adl-grid' },
            h('div', { className: 'adl-stat' }, h('b', null, stats?.meta?.total ?? '—'), h('span', null, '总词条')),
            h('div', { className: 'adl-stat' }, h('b', null, stats?.meta?.praise ?? '—'), h('span', null, '夸赞词')),
            h('div', { className: 'adl-stat' }, h('b', null, stats?.meta?.unclassified3 ?? '—'), h('span', null, '三级未分类')),
            h('div', { className: 'adl-stat' }, h('b', null, stats?.meta?.bulk ?? '—'), h('span', null, '组合词')),
            h('div', { className: 'adl-stat' }, h('b', null, stats?.vector?.count ?? '—'), h('span', null, '语义向量')),
          ),
          h('div', { className: 'adl-search' },
            h('input', { className: 'adl-input', value: debugQ, onChange: (e) => setDebugQ(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') runDebug(); }, placeholder: '输入要调试查询的词' }),
            h('button', { className: 'adl-btn primary', disabled: debugBusy, onClick: runDebug }, debugBusy ? '跑…' : '运行查询'),
          ),
          h('div', { className: 'adl-note' }, '调试只读：显示命中数、耗时、排序结果和返回字段；不会改词库、不会触发模型请求。'),
          debugResult ? h('div', null,
            h('div', { className: 'adl-k' }, `耗时 ${debugResult.ms} ms · 命中 ${debugResult.total} 条 · 数据 ${debugResult.meta?.total ?? '—'} 条`),
            h('pre', { className: 'adl-pre' }, JSON.stringify(debugResult, null, 2)),
          ) : h('div', { className: 'adl-empty' }, '运行一次查询看结果'),
          stats?.dataPath ? h('div', { className: 'adl-foot' }, '数据：' + stats.dataPath) : null,
        ) : null,
      );
    }

    function apply(ctx) {
      ctx.effect(() => {
        const id = 'dsh-anti-distortion-library-styles';
        if (!document.getElementById(id)) {
          const style = document.createElement('style');
          style.id = id; style.textContent = CSS; document.head.appendChild(style);
        }
        return () => { const el = document.getElementById(id); if (el && el.parentNode) el.parentNode.removeChild(el); };
      }, 'anti-distortion-library: styles');
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: 'anti-distortion-library', order: 48,
        label: () => '抗曲解库',
      }, (props) => h(ErrorBoundary, null, h(Section, props || {}))));
    }

    return { name: 'anti-distortion-library', inject: ['slots'], apply };
  },
});
