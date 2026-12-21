// Calm Field visual theme and chrome carried from the signed-off 7 Nov design (Plan 10).
// Self-contained single stylesheet: zero CDN links, zero external fonts, dark + light mode.

export const DASHBOARD_CSS = `:root {
  --bg: #101014;
  --panel: #17181D;
  --panel2: #1B1C22;
  --line: #30323A;
  --line2: #24252B;
  --t1: #ECECEA;
  --t2: #C9CAD0;
  --t3: #A9ABB3;
  --t4: #8C8E97;
  --good: #6CC08B;
  --warn: #FB8C3C;
  --run: #FACC15;
  --bad: #F08276;
  --off: #8C8E97;
  --run-fill: #FACC15;
  --warn-fill: #FB8C3C;
  --warn-bg: #261E10;
  --warn-line: #8A6A2A;
  --err-bg: #2B1614;
  --err-line: #B04A40;
  --link: #9DB4F0;
  --link-line: #5A7BD6;
  --accent: #3E63C8;
  --on-accent: #FFFFFF;
  --field: #6A6D77;
  --selected: #2C4485;
  --fs-title: 1.45rem;
  --fs-section: 1.05rem;
  --fs-row: 0.98rem;
  --fs-body: 0.92rem;
  --fs-caption: 0.82rem;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

@media (prefers-color-scheme: light) {
  :root {
    --bg: #FFFFFF;
    --panel: #F7F7F8;
    --panel2: #F0F0F2;
    --line: #D9D9DE;
    --line2: #E8E8EC;
    --t1: #0D0D0D;
    --t2: #353740;
    --t3: #55575F;
    --t4: #62646C;
    --good: #22693F;
    --warn: #A84A06;
    --run: #735600;
    --bad: #B42318;
    --off: #6B6E76;
    --run-fill: #F5C518;
    --warn-fill: #EA6C0A;
    --warn-bg: #FFF4E5;
    --warn-line: #B45309;
    --err-bg: #FDECEA;
    --err-line: #B42318;
    --link: #1F4FBF;
    --link-line: #3E63C8;
    --accent: #3E63C8;
    --on-accent: #FFFFFF;
    --field: #767680;
    --selected: #DCE5FB;
  }
}

* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--t1);
  font-family: var(--font);
  font-size: 15px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--link); }
a:hover { text-decoration: underline; }
code, pre { font-family: var(--mono); }

.wrap {
  max-width: 880px;
  margin: 0 auto;
  padding: 20px 22px 56px;
}

/* Top bar (7 Nov signed-off chrome) */
.topnav {
  display: flex;
  align-items: center;
  gap: 8px 20px;
  flex-wrap: wrap;
  padding: 0 0 14px;
  margin: 0 0 22px;
  border-bottom: 1px solid var(--line);
}
.navbrand {
  font-weight: 700;
  font-size: 1.28rem;
  color: var(--t1);
  text-decoration: none;
}
.navtabs { display: flex; gap: 4px; flex-wrap: wrap; }
.navtab {
  padding: 6px 12px;
  border-radius: 8px;
  color: var(--t2);
  text-decoration: none;
}
.navtab:hover { color: var(--t1); text-decoration: none; }
.navtab.on {
  color: var(--t1);
  background: color-mix(in srgb, var(--link) 22%, transparent);
  font-weight: 600;
}
.navgrow { flex: 1; }
.navlock {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--t2);
  font-size: 0.88rem;
}
.navsep { opacity: .65; }
.navlockbtn {
  font: inherit;
  background: none;
  border: 0;
  padding: 0;
  color: var(--t2);
  cursor: pointer;
}
.navlockbtn:hover { color: var(--t1); text-decoration: underline; }

/* Sub-tabs */
.subtabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin: 0 0 20px;
  border-bottom: 1px solid var(--line2);
  padding-bottom: 10px;
}
.subtab {
  padding: 5px 11px;
  border-radius: 7px;
  color: var(--t3);
  text-decoration: none;
  font-size: var(--fs-body);
}
.subtab:hover { color: var(--t1); text-decoration: none; }
.subtab.on {
  color: var(--t1);
  background: var(--panel2);
  font-weight: 600;
}

/* Typography & structure */
.ptitle { font-size: var(--fs-title); font-weight: 650; margin: 4px 0 6px; color: var(--t1); }
.pintro { color: var(--t2); margin: 0 0 18px; max-width: 72ch; font-size: var(--fs-body); }
.pnote { color: var(--t3); margin: 0 0 12px; font-size: var(--fs-caption); max-width: 72ch; }
.sect { font-size: var(--fs-section); font-weight: 600; margin: 24px 0 10px; color: var(--t1); }

/* Status dots & pills */
.dot {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: none;
}
.dot.on { background: var(--good); }
.dot.syncing { background: var(--good); animation: dot-pulse 1.8s ease-in-out infinite; }
.dot.run { background: var(--run-fill); }
.dot.attn { background: var(--warn-fill); }
.dot.bad { background: var(--bad); }
.dot.off { background: transparent; border: 2px solid var(--off); }
@keyframes dot-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.35; transform: scale(0.88); }
}
@media (prefers-reduced-motion: reduce) {
  .dot.syncing { animation: none; }
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: var(--fs-caption);
  border: 1px solid var(--line);
  color: var(--t2);
  background: var(--panel2);
  white-space: nowrap;
}
.pill.good { border-color: color-mix(in srgb, var(--good) 45%, var(--line)); color: var(--good); }
.pill.warn { border-color: var(--warn-line); background: var(--warn-bg); color: var(--warn); }
.pill.bad { border-color: var(--err-line); background: var(--err-bg); color: var(--bad); }

/* Panels & rows */
.panel {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 16px 18px;
  margin: 0 0 14px;
}
.panel.warn { background: var(--warn-bg); border-color: var(--warn-line); }
.panel.err { background: var(--err-bg); border-color: var(--err-line); }

.srows { border-top: 1px solid var(--line); margin: 8px 0 16px; }
.srow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 18px;
  padding: 13px 0;
  border-bottom: 1px solid var(--line);
}
.srow .smain { flex: 1 1 260px; min-width: 220px; }
.srow .stitle {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: var(--fs-row);
  font-weight: 600;
  color: var(--t1);
}
.srow .sline {
  margin: 4px 0 0 17px;
  color: var(--t2);
  font-size: var(--fs-body);
}
.srow.nodot .sline { margin-left: 0; }
.srow .sact {
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.srow .sact .actmsg {
  flex-basis: 100%;
  text-align: right;
  margin-top: 2px;
}
.rowmenu { position: relative; display: inline-block; }
.rowmenu > summary { list-style: none; }
.rowmenu > summary::-webkit-details-marker { display: none; }
.rowmenu-pop {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 20;
  min-width: 175px;
  padding: 6px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 9px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.rowmenu-pop .btn { width: 100%; justify-content: flex-start; }

/* Needs-you list */
.ohfix { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 8px; }
.ohfix li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 14px;
  padding: 12px 15px;
  background: var(--warn-bg);
  border: 1px solid var(--warn-line);
  border-radius: 9px;
  color: var(--t1);
}
.ohfix .ohmeta { flex: 1 1 240px; min-width: 0; }
.ohfix .ohmeta b { display: block; font-size: var(--fs-row); }
.ohfix .ohmeta span { color: var(--t2); font-size: var(--fs-body); }

/* Buttons & inputs */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 13px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--panel2);
  color: var(--t1);
  font: inherit;
  font-size: var(--fs-body);
  font-weight: 500;
  cursor: pointer;
  text-decoration: none;
  white-space: nowrap;
}
.btn:hover { border-color: var(--link-line); text-decoration: none; }
.btn:disabled { opacity: .55; cursor: default; }
.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
  font-weight: 600;
}
.btn.primary:hover { filter: brightness(1.08); }
.btn.danger {
  border-color: var(--err-line);
  color: var(--bad);
  background: var(--err-bg);
}
.btn.sm { padding: 4px 10px; font-size: var(--fs-caption); }

input[type="text"], input[type="password"], select, textarea {
  font: inherit;
  font-size: var(--fs-body);
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--t1);
}
input:focus-visible, select:focus-visible, textarea:focus-visible, .btn:focus-visible, .navtab:focus-visible {
  outline: 2px solid var(--link);
  outline-offset: 2px;
}

.rowform { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.pbuttons { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.actmsg { font-size: var(--fs-caption); color: var(--t3); }
.actmsg[data-state="ok"] { color: var(--good); }
.actmsg[data-state="error"] { color: var(--bad); }
.actmsg:empty { display: none; }

/* Tables */
table.dtable {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fs-body);
  margin: 8px 0 18px;
}
table.dtable th, table.dtable td {
  text-align: left;
  padding: 9px 10px;
  border-bottom: 1px solid var(--line2);
  vertical-align: top;
}
table.dtable th {
  color: var(--t3);
  font-weight: 600;
  font-size: var(--fs-caption);
  border-bottom-color: var(--line);
}

/* Exact-text viewer */
.verbatim {
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 16px 18px;
  font-family: var(--mono);
  font-size: 0.88rem;
  line-height: 1.55;
  overflow-x: auto;
}

/* Disclosure sheets */
details.sheet {
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel);
  margin: 12px 0;
}
details.sheet > summary {
  cursor: pointer;
  padding: 11px 14px;
  font-weight: 600;
  list-style: none;
  display: flex;
  align-items: center;
  gap: 8px;
}
details.sheet > summary::-webkit-details-marker { display: none; }
details.sheet > summary::before { content: "\\25B8"; color: var(--t3); }
details.sheet[open] > summary::before { content: "\\25BE"; }
details.sheet .sheet-body { padding: 4px 14px 14px; }

/* Filter chips & search bar */
.filterbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin: 10px 0 14px;
}
.chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--t2);
  font-size: var(--fs-caption);
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
}
.chip:hover { color: var(--t1); border-color: var(--link-line); text-decoration: none; }
.chip.on {
  background: color-mix(in srgb, var(--link) 22%, transparent);
  color: var(--t1);
  border-color: var(--link-line);
  font-weight: 600;
}
.chip .chipcnt { color: var(--t3); font-variant-numeric: tabular-nums; }
.psearch {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0 0 14px;
}
.psearch input[type="search"] {
  flex: 1 1 260px;
  min-width: 200px;
  max-width: 420px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--t1);
  font: inherit;
  font-size: var(--fs-body);
}
.psearch input[type="search"]:focus { outline: none; border-color: var(--accent); }

/* People rows */
.prow-id {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.avatar {
  flex: 0 0 36px;
  width: 36px;
  height: 36px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.82rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  border: 1px solid var(--line);
}
.avatar.av0 { background: rgba(110, 160, 255, 0.16); color: #9ec0ff; border-color: rgba(110, 160, 255, 0.3); }
.avatar.av1 { background: rgba(74, 210, 149, 0.14); color: #7ae2b2; border-color: rgba(74, 210, 149, 0.28); }
.avatar.av2 { background: rgba(242, 184, 75, 0.14); color: #f5cd7c; border-color: rgba(242, 184, 75, 0.28); }
.avatar.av3 { background: rgba(196, 148, 255, 0.16); color: #d5b4ff; border-color: rgba(196, 148, 255, 0.3); }
.avatar.av4 { background: rgba(94, 212, 226, 0.14); color: #8ce4ee; border-color: rgba(94, 212, 226, 0.28); }
.avatar.av5 { background: rgba(240, 134, 174, 0.15); color: #f6abc8; border-color: rgba(240, 134, 174, 0.3); }
.prow-meta { min-width: 0; flex: 1 1 auto; }
.prow-name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: var(--fs-row);
  font-weight: 600;
  color: var(--t1);
  word-break: break-word;
}
.prow-sub {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 4px;
  color: var(--t2);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}
.pbar {
  width: 96px;
  height: 5px;
  border-radius: 999px;
  background: var(--panel2);
  overflow: hidden;
  flex: 0 0 auto;
}
.pbar > span {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  opacity: 0.72;
}
.nowrap { white-space: nowrap; }

/* Minimal row links, inline drawers, connector picker & identity tags */
.rowlink { color: var(--t1); text-decoration: none; }
.rowlink:hover { color: var(--link); text-decoration: underline; }
.sublabel { font-weight: 400; color: var(--t3); font-size: var(--fs-body); }
.cgrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
  gap: 8px;
  margin: 8px 0 4px;
}
.ccard {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--t1);
  font: inherit;
  font-size: var(--fs-body);
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}
.ccard:hover { border-color: var(--link-line); background: var(--panel2); }
.ccard:disabled { opacity: .6; cursor: default; }
.ccard-meta { font-size: var(--fs-caption); color: var(--t3); font-weight: 400; }
.inline-drawer {
  flex: 1 0 100%;
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line2);
  background: var(--panel);
}
.inline-drawer[hidden] { display: none; }
.idline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  color: var(--t3);
  font-size: var(--fs-caption);
}
.idtag {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--line2);
  background: var(--panel);
  color: var(--t2);
  font-size: 0.78rem;
  white-space: nowrap;
}
.itemsnip {
  margin-top: 4px;
  color: var(--t3);
  font-size: var(--fs-caption);
  max-width: 68ch;
}
.compact-select {
  padding: 4px 8px;
  font-size: var(--fs-caption);
}

/* Segmented setting control (shows selected state calmly instead of CTA blue) */
.seg {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--bg);
  gap: 2px;
}
.seg-opt {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--t3);
  font: inherit;
  font-size: var(--fs-caption);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.seg-opt:hover:not(.on) { color: var(--t1); background: var(--panel2); }
.seg-opt.on {
  background: var(--panel2);
  border-color: var(--line);
  color: var(--t1);
  font-weight: 600;
  cursor: default;
}
.btn.uptodate {
  color: var(--good);
  border-color: color-mix(in srgb, var(--good) 40%, var(--line));
  background: var(--panel);
  cursor: default;
}

/* Grouped chat messages inside Privacy -> Your items */
.chatburst {
  flex: 1 0 100%;
  margin-top: 8px;
}
.chatburst > summary {
  cursor: pointer;
  color: var(--t3);
  font-size: var(--fs-caption);
  user-select: none;
}
.chatburst > summary:hover { color: var(--t1); }
.chatburst-list {
  margin-top: 8px;
  padding-left: 12px;
  border-left: 2px solid var(--line2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.chatburst-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  padding: 4px 0;
}
.chatburst-text {
  flex: 1 1 260px;
  min-width: 0;
  font-size: var(--fs-body);
  color: var(--t1);
}
.chatburst-meta {
  font-size: var(--fs-caption);
  color: var(--t3);
}

/* Banner for undo / notifications */
.banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--panel);
  margin: 0 0 16px;
}
.banner[hidden] { display: none; }

/* Option A drill-down folder picker (1.x segmented tree + quiet inline privacy) */
.ftree-crumbs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin: 0 0 12px;
}
.ftree-trail {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--fs-body);
  color: var(--t2);
}
.ftree-trail a { color: var(--link); text-decoration: none; }
.ftree-trail a:hover { text-decoration: underline; }
.ftree-sep { color: var(--t4); }
.ftree-cur { color: var(--t1); font-weight: 600; }

.ftree-this {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 2px 12px;
  margin: 0 0 12px;
}
.this-tag {
  font-size: 0.72rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--t3);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 1px 7px;
  white-space: nowrap;
  flex: none;
}

.ftree-rows {
  border-top: 1px solid var(--line);
  margin: 6px 0 14px;
}
.frow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 9px 6px;
  border-bottom: 1px solid var(--line2);
  transition: background 120ms ease;
}
.frow.this-row { border-bottom: 0; padding: 10px 2px; }
.frow.frow-empty { padding: 16px 4px; }
.frow.frow-dirty {
  box-shadow: inset 3px 0 0 var(--accent);
  background: color-mix(in srgb, var(--accent) 7%, transparent);
  padding-left: 10px;
}
.frow-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 220px;
}
.fchev {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--t3);
  text-decoration: none;
  font-size: 1.15rem;
  line-height: 1;
  flex: none;
}
.fchev:hover {
  background: var(--panel2);
  color: var(--t1);
  text-decoration: none;
}
.fchev-gap {
  width: 24px;
  flex: none;
}
.fname {
  font-size: var(--fs-row);
  font-weight: 550;
  color: var(--t1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fname-link {
  color: var(--t1);
  text-decoration: none;
}
.fname-link:hover {
  color: var(--link);
  text-decoration: underline;
}
.ftag-mixed {
  font-size: 0.72rem;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--warn-line);
  background: var(--warn-bg);
  color: var(--warn);
  white-space: nowrap;
  flex: none;
}
.fmeta {
  font-size: var(--fs-caption);
  color: var(--t3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex: none;
}
.frow-ctrl {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.fseg {
  padding: 2px;
  border-radius: 8px;
}
.fseg .seg-opt {
  padding: 4px 10px;
  font-size: 0.8rem;
}
.fseg .seg-opt.on {
  background: var(--selected);
  border-color: var(--link-line);
  color: var(--t1);
  font-weight: 600;
  cursor: pointer;
}
.fseg .seg-opt.inherited {
  background: var(--panel2);
  border-color: var(--line2);
  color: var(--t2);
  font-weight: 500;
  cursor: pointer;
}
.fseg .seg-opt.inherited:hover {
  color: var(--t1);
  border-color: var(--line);
}
.priv-pill {
  padding: 4px 8px;
  font-size: 0.8rem;
  border-radius: 7px;
  border: 1px solid var(--line2);
  background: transparent;
  color: var(--t3);
  cursor: pointer;
  min-width: 96px;
}
.priv-pill:hover {
  border-color: var(--line);
  color: var(--t2);
}
.priv-pill.priv-10 {
  color: var(--t1);
  border-color: var(--line);
  background: var(--panel2);
}
.priv-pill.priv-20 {
  color: var(--warn);
  border-color: var(--warn-line);
  background: var(--warn-bg);
}
.priv-pill.priv-30 {
  color: var(--bad);
  border-color: var(--err-line);
  background: var(--err-bg);
}

.fexc-list {
  border-top: 1px solid var(--line);
  margin: 6px 0 18px;
}
.fexc-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 6px;
  border-bottom: 1px solid var(--line2);
  color: var(--t1);
  text-decoration: none;
}
.fexc-item:hover {
  background: var(--panel);
  text-decoration: none;
}
.fexc-path {
  font-size: var(--fs-body);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.fexc-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.fexc-arrow {
  color: var(--t3);
  font-size: 1.05rem;
}

.picker-savebar {
  position: sticky;
  bottom: 14px;
  margin-top: 18px;
  padding: 12px 16px;
  border-radius: 10px;
  border: 1px solid var(--link-line);
  background: var(--panel);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  flex-wrap: wrap;
  z-index: 15;
}
.picker-save-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.picker-save-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.approval-meta {
  display: flex;
  align-items: center;
  gap: 8px 10px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.approval-summary {
  font-size: 1.04rem;
  line-height: 1.45;
  margin: 0 0 10px;
  overflow-wrap: anywhere;
}
.approval-actions {
  gap: 10px;
}
.approval-actions .btn {
  min-height: 44px;
  padding: 10px 18px;
}

@media (max-width: 700px) {
  .wrap { padding: 14px 14px 44px; }
  .srow .sact { justify-content: flex-start; }
  .navgrow { display: none; }
  .frow { flex-wrap: wrap; }
  .frow-ctrl { padding-left: 32px; }
  .frow.this-row .frow-ctrl { padding-left: 0; }
  .approval-card, .approval-fresh { padding: 16px; }
  .approval-actions { flex-direction: column; align-items: stretch; }
  .approval-actions .btn { width: 100%; justify-content: center; text-align: center; min-height: 48px; font-size: 1rem; }
}
`;
