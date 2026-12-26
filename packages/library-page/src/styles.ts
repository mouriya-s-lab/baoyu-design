/**
 * The page's CSS. It reads neutral tokens (`--oa-page-*`, listed in the README) that the host maps onto its own design
 * tokens, and two attributes on the page's root (`.oa-page`): `data-theme="dark"` for the dark look, and
 * `data-platform="darwin"` for the room a macOS window's title bar takes (`--oa-page-top-clearance`). Every class starts
 * with `oa-`: nothing here reaches the app around the page. The settings view's classes start with `oa-set-`, a folder's sharing's with `oa-fs-`, the gallery's with `oa-g`.
 */

import { GALLERY_CSS } from './gallery/styles.ts';

/** The move dialogs also open outside the library, in the Shell of an open artifact. */
export const MOVE_DIALOG_CSS = `
.oa-dialog p+p{margin-top:8px}
.oa-menu-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.oa-menu-rule{height:.5px;margin:6px 4px;background:var(--oa-page-border)}
.oa-tick{flex:none;margin-left:16px;color:var(--oa-page-accent)}
.oa-scrim{position:fixed;inset:0;z-index:1100;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.36)}
.oa-dialog{width:min(420px,100%);padding:20px;border-radius:16px;background:var(--oa-page-bg);box-shadow:0 18px 48px -12px rgba(0,0,0,.4)}
.oa-dialog:focus{outline:none}
.oa-dialog h2{margin:0 0 12px;font-size:16px;font-weight:600;line-height:24px;overflow-wrap:anywhere}
.oa-dialog p{margin:0;color:var(--oa-page-text-secondary);font-size:14px;line-height:1.55;overflow-wrap:anywhere}
.oa-dialog input{box-sizing:border-box;width:100%;height:38px;padding:0 12px;border:1px solid var(--oa-page-border);border-radius:10px;background:none;color:var(--oa-page-text-primary);font:inherit;outline:none}
.oa-dialog input:focus{border-color:var(--oa-page-accent)}
.oa-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px}
.oa-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 14px;border:0;border-radius:9px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary);font:inherit;font-weight:500;cursor:pointer}
.oa-btn:hover{background:color-mix(in srgb,var(--oa-page-text-primary) 12%,var(--oa-page-bg))}
.oa-btn:disabled{color:var(--oa-page-text-caption);cursor:default;background:var(--oa-page-hover-bg)}
.oa-btn[data-primary=true]{background:var(--oa-page-accent);color:#fff}
.oa-btn[data-primary=true]:hover:not(:disabled){filter:brightness(1.08)}
.oa-btn[data-primary=true]:disabled{background:var(--oa-page-hover-bg);color:var(--oa-page-text-caption)}
.oa-move-text{display:flex;flex-direction:column;flex:1;min-width:0}
.oa-move-path{overflow:hidden;color:var(--oa-page-text-tertiary);font-size:12px;line-height:16px;text-overflow:ellipsis}
.oa-move-none{margin:4px 10px;color:var(--oa-page-text-tertiary);font-size:13px}
.oa-move-group{margin:2px 0 0;padding:6px 10px 4px;color:var(--oa-page-text-tertiary);font-size:12px;font-weight:500;line-height:16px}
.oa-move-access{flex:none;margin-left:auto;padding-left:8px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:16px}
.oa-move-access+.oa-tick{margin-left:6px}
.oa-field-label{display:block;margin:14px 0 6px;color:var(--oa-page-text-secondary);font-size:13px;font-weight:500;line-height:18px}
.oa-dialog h2+.oa-field-label{margin-top:0}
.oa-dialog .oa-field-error{margin-top:6px;color:var(--oa-page-danger);font-size:13px;line-height:18px}
.oa-move-box{box-sizing:border-box;max-height:240px;margin-top:8px;padding:4px;overflow:auto;border:1px solid var(--oa-page-border);border-radius:10px}
.oa-move-option{display:flex;align-items:center;gap:10px;min-height:32px;padding:4px 10px 4px calc(10px + var(--oa-level,0) * 14px);border-radius:8px;cursor:pointer}
.oa-move-option:hover,.oa-move-option[data-active=true]{background:var(--oa-page-hover-bg)}
.oa-move-option[aria-selected=true]{font-weight:500}
.oa-move-option[aria-disabled=true]{color:var(--oa-page-text-caption);cursor:default}
.oa-move-option .oa-tick{margin-left:auto}
`;

/**
 * A template's start form (components/StartFrame.tsx, StartFields.tsx, StartTarget.tsx): the template beside its fields,
 * which scroll over the foot with who takes the work and the button; a drop zone for files (a `source` input's text box
 * inside it), the files added, the choices beside each other, and, closed, More options with what they are set to and
 * the prompt it all makes. A text box grows with what is in it (`field-sizing`, which ignores `rows`), so the height it
 * opens at is given per `rows`: a source's is the tallest, as it may be a long text as well as an address.
 *
 * The menu of who takes the work opens over the form, above its button: it hangs from the foot, not from the window, so
 * the dialog does not clip it and is never shorter than it.
 */
export const START_FORM_CSS = `
.oa-dialog[data-wide=true]>.oa-start{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}
.oa-dialog[data-wide=true].oa-start-dialog{position:relative;width:min(1000px,100%);min-height:min(560px,calc(100vh - 48px));max-height:min(700px,calc(100vh - 48px));padding:0}
.oa-start-dialog .oa-gdetail-close{background:var(--oa-page-bg)}
.oa-start-dialog .oa-gdetail-close:hover{background:var(--oa-page-hover-bg)}
.oa-start-cols{flex:1 1 auto;min-height:0;display:flex}
.oa-start-side{flex:none;box-sizing:border-box;width:340px;display:flex;flex-direction:column;gap:18px;padding:24px;overflow-y:auto;border-radius:16px 0 0 16px;background:color-mix(in srgb,var(--oa-page-text-primary) 3%,var(--oa-page-bg))}
.oa-start-side>*{flex:none}
.oa-start-pic{display:flex;aspect-ratio:3/2;border-radius:10px;overflow:hidden;background:var(--oa-page-hover-bg)}
.oa-start-pic .oa-gcard-img{object-position:top center}
.oa-dialog .oa-start-side h2{margin:0;font-size:20px;line-height:28px}
.oa-dialog .oa-start-line{margin-top:2px;font-size:13px;line-height:18px}
.oa-start-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 12px;margin:0;font-size:13px;line-height:19px}
.oa-start-facts dt{color:var(--oa-page-text-tertiary)}
.oa-start-facts dd{margin:0;overflow-wrap:anywhere}
.oa-start-facts .oa-start-about{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:5}
.oa-start-details{align-self:flex-start;font-size:13px;line-height:18px}
.oa-start-command{margin-top:auto;padding-top:16px;border-top:1px solid var(--oa-page-border)}
.oa-start-command-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.oa-start-command-head h3{margin:0;font-size:13px;font-weight:500;line-height:18px}
.oa-start-command-head .oa-btn{flex:none;height:28px;padding:0 10px;font-size:12px}
.oa-start-command-text{box-sizing:border-box;max-height:92px;margin:0;padding:9px 11px;overflow-y:auto;border:1px solid var(--oa-page-border);border-radius:8px;background:var(--oa-page-bg);color:var(--oa-page-text-primary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.oa-start-command-text:focus-visible{outline:2px solid var(--oa-page-accent);outline-offset:1px}
.oa-dialog .oa-start-command-files{margin-top:6px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:17px}
.oa-start-fields{flex:1 1 auto;min-width:0;display:flex;flex-direction:column}
.oa-start-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:24px 28px 20px}
.oa-start-body>.oa-start-field:first-child>.oa-field-label{margin-top:0;padding-right:28px;color:var(--oa-page-text-primary);font-size:16px;font-weight:600;line-height:24px}
.oa-start-body>.oa-start-field:first-child .oa-start-text[rows="2"]{min-height:108px}
.oa-start-foot{flex:none;display:flex;flex-direction:column;gap:8px;padding:16px 28px 20px;border-top:1px solid var(--oa-page-border)}
.oa-start-go{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:6px 12px}
.oa-start-go[data-buttons=two]{display:flex;justify-content:flex-end;gap:8px}
.oa-start-go>.oa-btn{min-width:104px;height:40px;font-size:14px}
.oa-start-go>.oa-btn[data-primary=true]{font-weight:600}
.oa-dialog .oa-target-note{grid-column:1/-1;order:1;min-height:18px;margin:0;font-size:12px;line-height:18px}
.oa-start-install{display:flex;flex-direction:column;gap:4px}
.oa-dialog .oa-start-install>p{color:var(--oa-page-text-tertiary);font-size:12px;line-height:17px}
.oa-target{position:relative;display:flex;align-items:center;gap:8px;min-width:0}
.oa-target-label{flex:none;color:var(--oa-page-text-secondary);font-size:13px;font-weight:500}
.oa-target-box{flex:0 1 auto;min-width:0}
.oa-target-button{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;min-width:180px;height:40px;padding:0 10px 0 12px;border:1px solid var(--oa-page-border-strong);border-radius:10px;background:var(--oa-page-bg);color:var(--oa-page-text-primary);font:inherit;font-size:14px;font-weight:500;cursor:pointer}
.oa-target-button:hover:not(:disabled),.oa-target-button[aria-expanded=true]{background:var(--oa-page-hover-bg)}
.oa-target-button:focus-visible{outline:2px solid var(--oa-page-accent);outline-offset:1px}
.oa-target-button:disabled{color:var(--oa-page-text-tertiary);cursor:default}
.oa-target-button>.oa-target-name{flex:1;text-align:left}
.oa-target-button>svg{flex:none;color:var(--oa-page-text-tertiary)}
.oa-target-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-target-model{flex:0 1 auto;width:auto;min-width:0;max-width:150px;height:40px;font-size:13px}
.oa-target-menu{position:absolute;bottom:calc(100% + 8px);left:0;z-index:3;box-sizing:border-box;width:min(420px,calc(100vw - 32px));max-height:min(480px,calc(100vh - 170px));padding:8px;overflow-y:auto;overscroll-behavior:contain;border:1px solid var(--oa-page-border);border-radius:14px;background:var(--oa-page-bg);box-shadow:0 12px 36px -8px rgba(0,0,0,.32)}
.oa-dialog .oa-target-group{padding:10px 10px 4px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-target-menu>:first-child>.oa-target-group{padding-top:4px}
.oa-target-group>b{margin-right:4px;color:var(--oa-page-text-primary);font-size:13px;font-weight:600}
.oa-target-row{display:flex;align-items:center;gap:10px;width:100%;min-height:40px;padding:6px 10px;border:0;border-radius:9px;background:none;color:var(--oa-page-text-primary);font:inherit;font-size:14px;line-height:20px;text-align:left;cursor:pointer}
.oa-target-row:hover,.oa-target-row:focus-visible{outline:none;background:var(--oa-page-hover-bg)}
.oa-target-row[aria-checked=true]{background:color-mix(in srgb,var(--oa-page-accent) 9%,transparent)}
.oa-target-row[aria-checked=true]:focus-visible{background:color-mix(in srgb,var(--oa-page-accent) 16%,transparent)}
.oa-target-row>svg{flex:none;color:var(--oa-page-text-secondary)}
.oa-target-row[aria-checked=true]>svg:last-child{color:var(--oa-page-accent)}
.oa-target-text{flex:1;min-width:0;display:flex;flex-direction:column}
.oa-target-text>.oa-target-name{font-weight:500}
.oa-target-about{overflow:hidden;color:var(--oa-page-text-tertiary);font-size:12px;line-height:17px;text-overflow:ellipsis;white-space:nowrap}
.oa-pfoot>.oa-target{flex-wrap:wrap}
.oa-pfoot .oa-target-box{flex:1 1 0}
.oa-pfoot .oa-target-model{flex:1 1 40%;max-width:none}
.oa-pfoot .oa-target-note{text-align:center}
.oa-start-field{margin-bottom:2px}
.oa-start-choice{margin:0;padding:0;border:0;min-width:0}
.oa-start-choice legend{padding:0}
.oa-start-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(200px,100%),1fr));gap:0 12px}
.oa-start-row>*{min-width:0}
.oa-start-check{display:flex;align-items:flex-start;gap:8px;padding:4px 0;font-size:14px;line-height:20px;cursor:pointer;overflow-wrap:anywhere}
.oa-dialog .oa-start-check input{flex:none;width:16px;height:16px;margin:2px 0 0;accent-color:var(--oa-page-accent)}
.oa-start-check{margin-top:12px}
.oa-start-required{color:var(--oa-page-text-tertiary);font-weight:400}
.oa-start-select{box-sizing:border-box;width:100%;height:38px;padding:0 32px 0 12px;appearance:none;text-overflow:ellipsis;border:1px solid var(--oa-page-border);border-radius:10px;background:var(--oa-page-bg) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' fill='none' stroke='%23888' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m3 4.5 3 3 3-3'/%3E%3C/svg%3E") no-repeat right 12px center;color:var(--oa-page-text-primary);font:inherit}
.oa-start-select:focus{outline:none;border-color:var(--oa-page-accent)}
.oa-start-text{box-sizing:border-box;display:block;width:100%;min-height:38px;max-height:220px;padding:8px 12px;border:1px solid var(--oa-page-border);border-radius:10px;background:none;color:var(--oa-page-text-primary);font:inherit;font-size:14px;line-height:20px;resize:vertical;field-sizing:content}
.oa-start-text[rows="2"]{min-height:58px}
.oa-start-text[rows="3"]{min-height:78px}
.oa-start-text:focus{outline:none;border-color:var(--oa-page-accent)}
.oa-dialog [aria-invalid=true]{border-color:var(--oa-page-danger)}
.oa-dialog .oa-start-help{margin-top:6px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-start-drop{border-radius:12px;outline:1px dashed transparent;outline-offset:3px}
.oa-start-drop:has(>.oa-start-text){border:1px solid var(--oa-page-border)}
.oa-start-drop:has(>.oa-start-text:focus){border-color:var(--oa-page-accent)}
.oa-dialog .oa-start-drop:has(>.oa-start-text[aria-invalid=true]){border-color:var(--oa-page-danger)}
.oa-start-drop>.oa-start-text{padding:10px 12px 4px;border:0}
.oa-start-drop:has(>.oa-start-text)>.oa-start-drop-row{margin:4px 8px 8px}
.oa-start-drop:has(>.oa-start-text)>.oa-start-files{margin:0 8px 8px 12px}
.oa-start-drop[data-over=true]{outline-color:var(--oa-page-accent);background:color-mix(in srgb,var(--oa-page-accent) 6%,transparent)}
.oa-start-drop-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-top:8px}
.oa-start-drop>.oa-start-drop-row:first-child{margin-top:0}
.oa-start-drop-row .oa-btn{height:30px;padding:0 10px;font-size:13px}
.oa-start-drop-hint{color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-start-files{margin:8px 0 0;padding:0;list-style:none}
.oa-start-files li{display:flex;align-items:center;gap:8px;min-height:28px;font-size:13px}
.oa-start-file-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-start-file-size{flex:none;color:var(--oa-page-text-tertiary);font-size:12px}
.oa-start-remove{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:none;color:var(--oa-page-text-secondary);cursor:pointer}
.oa-start-remove:hover{background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary)}
.oa-start-more{margin-top:14px;border-top:.5px solid var(--oa-page-border)}
.oa-start-more>summary{display:flex;align-items:baseline;gap:8px;padding:10px 0 0;border-radius:6px;font-size:13px;line-height:18px;list-style:none;cursor:pointer}
.oa-start-more>summary::-webkit-details-marker{display:none}
.oa-start-more>summary::before{content:"";flex:none;align-self:center;width:6px;height:6px;margin:0 2px 0 3px;border:solid var(--oa-page-text-tertiary);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
.oa-start-more[open]>summary::before{transform:rotate(45deg) translate(-1px,-1px)}
.oa-start-more>summary:focus-visible{outline:2px solid var(--oa-page-accent);outline-offset:1px}
.oa-start-more-title{flex:none;color:var(--oa-page-text-secondary);font-weight:500}
.oa-start-more>summary:hover .oa-start-more-title{color:var(--oa-page-text-primary)}
.oa-start-more-now{flex:1;min-width:0;overflow:hidden;color:var(--oa-page-text-tertiary);font-size:12px;text-overflow:ellipsis;white-space:nowrap}
.oa-start-more[open] .oa-start-more-now{display:none}
.oa-start-preview-box{margin-top:10px;padding:12px;border-radius:10px;background:color-mix(in srgb,var(--oa-page-accent) 7%,var(--oa-page-bg))}
.oa-start-preview-foot{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;margin-top:10px}
.oa-start-preview-foot>.oa-btn{flex:none;height:30px;padding:0 10px;background:var(--oa-page-bg);font-size:13px}
.oa-dialog .oa-start-preview .oa-prompt-hint{margin:0;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-start-prompt{max-height:240px;margin:0;overflow-y:auto;color:var(--oa-page-text-primary);font:inherit;font-size:13px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.oa-start-prompt:focus-visible{outline:2px solid var(--oa-page-accent);outline-offset:3px;border-radius:4px}
.oa-start-code{padding:1px 5px;border-radius:5px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}
.oa-save-template-bases{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:0 12px}
.oa-save-template-bases .oa-start-check{margin-top:0}
@media (max-width:860px){.oa-start-side{width:270px;padding:20px}.oa-start-body{padding:20px 20px 16px}.oa-start-foot{padding:14px 20px 16px}}
@media (max-width:720px){.oa-start-cols{flex-direction:column}.oa-start-side{width:auto;gap:8px;padding:16px 52px 12px 20px;border-radius:16px 16px 0 0}.oa-start-pic,.oa-start-facts,.oa-start-command{display:none}.oa-start-fields{min-height:0}}
@media (max-height:560px){.oa-start-body{padding-top:16px}.oa-start-foot{padding-top:10px;padding-bottom:12px}}
.oa-menu-note{max-width:280px;padding:4px 10px 6px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:16px;white-space:normal;overflow-wrap:anywhere}
.oa-menu-item.oa-menu-tall{height:auto;min-height:34px;align-items:flex-start;white-space:normal}
.oa-menu-tall .oa-menu-label{max-width:250px;white-space:normal}
.oa-prompt{flex:none;margin:0 0 14px;padding:10px 12px 10px;border-radius:12px;background:color-mix(in srgb,var(--oa-page-accent) 6%,var(--oa-page-bg));box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--oa-page-accent) 24%,transparent)}
.oa-prompt-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;margin-bottom:6px}
.oa-prompt-title{color:var(--oa-page-text-primary);font-size:13px;font-weight:600;line-height:18px}
.oa-prompt-language{display:flex;align-items:center;gap:6px;color:var(--oa-page-text-secondary);font-size:12px}
.oa-prompt-language select{field-sizing:content;min-width:78px;height:26px;padding:0 5px;border:1px solid var(--oa-page-border);border-radius:7px;background:var(--oa-page-bg);color:var(--oa-page-text-primary);font:inherit;cursor:pointer}
.oa-prompt-language select:focus-visible{outline:2px solid var(--oa-page-accent);outline-offset:1px}
.oa-prompt-text{display:block;width:100%;box-sizing:border-box;min-height:62px;max-height:220px;padding:7px 10px;border:1px solid var(--oa-page-border);border-radius:9px;background:var(--oa-page-bg);color:var(--oa-page-text-primary);font:inherit;font-size:13px;line-height:20px;resize:vertical;field-sizing:content;outline:none}
.oa-prompt-text:focus{border-color:var(--oa-page-accent)}
.oa-prompt-footer{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px 12px;margin-top:6px}
.oa-prompt-footer>.oa-btn{flex:none}
.oa-btn[data-testid=template-prompt-copy][data-copied=true]{color:var(--oa-page-accent)}
.oa-prompt .oa-prompt-hint{flex:1 1 190px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-gdetail-prompt>.oa-prompt{margin:0}
`;

/** The Open Artifacts page. */
/**
 * A narrow page (`data-narrow` on the root, below `NARROW_PAGE` pixels, as in a side panel): a bar instead of the
 * heading and its tabs, the narrow home's sections, and the dialogs that take the whole page (`data-panel`).
 */
export const NARROW_CSS = `
.oa-page[data-narrow=true] .oa-content{padding:0 16px 32px}
.oa-nbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:6px;min-height:48px;margin:0 -16px 16px;padding:0 10px 0 16px;border-bottom:.5px solid var(--oa-page-border);background:var(--oa-page-bg)}
:where(.oa-page)[data-platform=darwin] .oa-nbar{padding-top:var(--oa-page-top-clearance,0px)}
.oa-nbar[data-back=true]{padding-left:8px}
.oa-nbar .oa-title{flex:1 1 auto}
.oa-nbar h1{flex:0 1 auto;min-width:0;margin:0;overflow:hidden;font-size:15px;font-weight:600;line-height:20px;text-overflow:ellipsis;white-space:nowrap}
.oa-nbar[data-back=true] h1{flex:1 1 auto}
.oa-nbar h1:focus{outline:none}
.oa-nbar .oa-tools{flex:none;gap:2px}
.oa-nsearch{margin:-4px 0 14px}
.oa-nsearch .oa-search{box-sizing:border-box;width:100%;height:36px}
.oa-nhome{display:flex;flex-direction:column;gap:24px;padding-top:4px}
.oa-nsection{display:flex;flex-direction:column;gap:10px;min-width:0}
.oa-nsection-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.oa-nsection-title{margin:0;color:var(--oa-page-text-secondary);font-size:12px;font-weight:600;line-height:16px}
.oa-nlink{flex:none;padding:0;border:0;background:none;color:var(--oa-page-accent);font:inherit;font-size:12px;line-height:16px;cursor:pointer}
.oa-nlink:hover{text-decoration:underline}
.oa-nchips{display:flex;flex-wrap:wrap;gap:8px}
.oa-nchip{display:inline-flex;align-items:center;gap:8px;max-width:100%;height:32px;padding:0 10px 0 6px;border:0;border-radius:8px;background:none;box-shadow:inset 0 0 0 .5px var(--oa-page-border-strong,var(--oa-page-border));color:var(--oa-page-text-primary);font:inherit;font-size:13px;line-height:18px;white-space:nowrap;cursor:pointer}
.oa-nchip:hover{background:var(--oa-page-hover-bg)}
.oa-nchip-glyph{flex:none;display:flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:5px;background:var(--oa-wash);color:var(--oa-ink)}
:where(.oa-page)[data-theme=dark] .oa-nchip-glyph{background:color-mix(in srgb,var(--oa-ink) 36%,var(--oa-page-bg));color:var(--oa-wash)}
.oa-nchip-glyph[data-plain=true]{background:var(--oa-page-hover-bg);color:var(--oa-page-text-secondary)}
.oa-nchip[data-more=true]{padding:0 8px;box-shadow:none;color:var(--oa-page-text-secondary)}
.oa-nchip[data-more=true]:hover{color:var(--oa-page-text-primary)}
.oa-ntemplates,.oa-nrecent{margin:0;padding:0;list-style:none}
.oa-ntemplate{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:.5px solid var(--oa-page-border)}
.oa-ntemplate:last-child{border-bottom:0}
.oa-ntemplate-open{display:flex;flex:1 1 auto;align-items:center;gap:12px;min-width:0;padding:0;border:0;border-radius:8px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.oa-ntemplate-pic{flex:none;display:flex;width:40px;height:40px;border-radius:10px;overflow:hidden;background:var(--oa-page-hover-bg)}
.oa-ntemplate-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.oa-ntemplate-name{display:flex;align-items:center;gap:6px;min-width:0;font-size:14px;font-weight:600;line-height:20px}
.oa-ntemplate-name>span[dir]{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-ntemplate .oa-gofficial{padding:0 6px 0 4px;font-size:10px;line-height:15px}
.oa-ntemplate-sub{display:flex;align-items:baseline;gap:8px;min-width:0}
.oa-ntemplate-line{min-width:0;overflow:hidden;color:var(--oa-page-text-secondary);font-size:12px;line-height:17px;text-overflow:ellipsis;white-space:nowrap}
.oa-ntemplate-use{flex:none;height:28px;padding:0 12px;border:0;border-radius:8px;background:none;box-shadow:inset 0 0 0 .5px var(--oa-page-border-strong,var(--oa-page-border));color:var(--oa-page-text-primary);font:inherit;font-size:13px;font-weight:500;cursor:pointer}
.oa-ntemplate-use:hover{background:var(--oa-page-hover-bg)}
.oa-nrow{box-sizing:border-box;display:flex;align-items:center;gap:10px;width:calc(100% + 16px);min-height:44px;margin:0 -8px;padding:6px 8px;border:0;border-radius:8px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.oa-nrow:hover:not(:disabled){background:var(--oa-page-hover-bg)}
.oa-nrow:disabled{cursor:default}
.oa-nrow .oa-glyph{width:28px;height:28px;border-radius:7px}
.oa-nrow-text{display:flex;flex-direction:column;min-width:0}
.oa-nrow-name{overflow:hidden;font-size:13px;font-weight:500;line-height:18px;text-overflow:ellipsis;white-space:nowrap}
.oa-nrow-meta{overflow:hidden;color:var(--oa-page-text-tertiary);font-size:11px;line-height:16px;text-overflow:ellipsis;white-space:nowrap}
.oa-nrecent-skeleton{height:40px;margin-bottom:4px;border-radius:8px;background:var(--oa-page-skeleton-bg,var(--oa-page-hover-bg))}
.oa-nrecent-empty{margin:0;color:var(--oa-page-text-tertiary);font-size:13px}
.oa-nhome .oa-empty{padding:12px 0}
:is(.oa-nchip,.oa-nlink,.oa-ntemplate-open,.oa-ntemplate-use,.oa-nrow):focus-visible{outline:var(--oa-page-focus-ring-width,2px) solid var(--oa-page-focus-ring-color,var(--oa-page-accent));outline-offset:2px}
.oa-page[data-narrow=true] .oa-gallery{gap:14px}
.oa-page[data-narrow=true] .oa-gallery-top{gap:8px}
.oa-page[data-narrow=true] .oa-search.oa-gallery-search{flex:1 1 100%;max-width:none;height:36px}
.oa-page[data-narrow=true] .oa-gsource-pick{height:36px;font-size:13px}
.oa-page[data-narrow=true] .oa-gallery-add{height:36px;padding:0 12px}
.oa-page[data-narrow=true] .oa-gallery-cats{flex-wrap:nowrap;width:100%;padding:2px 0;overflow-x:auto;scrollbar-width:none}
.oa-page[data-narrow=true] .oa-grecent>ul{grid-template-columns:minmax(0,1fr)}
.oa-page[data-narrow=true] .oa-grecent-pic{width:56px;height:40px}
.oa-page[data-narrow=true] .oa-gallery-refresh{justify-content:center;width:36px;height:36px;padding:0}
.oa-page[data-narrow=true] .oa-gallery-refresh-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.oa-page[data-narrow=true] .oa-gallery-grid{gap:14px}
.oa-page[data-narrow=true] .oa-gmarket{padding:12px}
.oa-page[data-narrow=true] .oa-gmarket-text{flex-basis:200px}
.oa-scrim[data-panel=true]{position:absolute;inset:0;padding:0;align-items:stretch;justify-content:stretch;background:var(--oa-page-bg)}
.oa-scrim[data-panel=true]>.oa-dialog[data-panel=true]{position:relative;display:flex;flex-direction:column;box-sizing:border-box;width:100%;max-width:none;height:100%;max-height:none;padding:0;border-radius:0;box-shadow:none;overflow:hidden}
:where(.oa-page)[data-platform=darwin] .oa-scrim[data-panel=true]>.oa-dialog[data-panel=true]{padding-top:var(--oa-page-top-clearance,0px)}
.oa-scrim[data-panel=true]>.oa-dialog[data-panel=true]>:is(form,.oa-gconfirm){flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:0;margin:0;padding:0;overflow:hidden}
.oa-pbar{flex:none;display:flex;align-items:center;gap:6px;min-height:48px;padding:0 16px 0 8px;border-bottom:.5px solid var(--oa-page-border);background:var(--oa-page-bg)}
.oa-dialog .oa-pbar h2{flex:0 1 auto;min-width:0;margin:0;overflow:hidden;font-size:15px;font-weight:600;line-height:20px;text-overflow:ellipsis;white-space:nowrap}
.oa-pbody{flex:1 1 auto;min-height:0;overflow-y:auto;padding:16px 16px 20px}
.oa-pbody>.oa-ppic,.oa-pbody>.oa-pline,.oa-pbody>.oa-start-details{margin-bottom:14px}
.oa-gconfirm .oa-pbody{display:flex;flex-direction:column;gap:12px}
.oa-pfoot{flex:none;display:flex;flex-direction:column;gap:10px;padding:14px 16px 18px;border-top:.5px solid var(--oa-page-border);background:color-mix(in srgb,var(--oa-page-hover-bg) 45%,var(--oa-page-bg))}
.oa-pfoot .oa-btn{width:100%;height:40px;font-size:14px}
.oa-pfoot-row{display:flex;gap:10px}
.oa-pfoot-row>.oa-btn{flex:1 1 0;width:auto;min-width:0}
.oa-pfoot .oa-btn[data-primary=true]{font-weight:600}
.oa-pfoot[data-buttons=row]{flex-direction:row}
.oa-pfoot[data-buttons=row]>.oa-btn{flex:1 1 0;width:auto;min-width:0}
.oa-ppic{flex:none;display:flex;aspect-ratio:16/9;border-radius:8px;overflow:hidden;background:var(--oa-page-hover-bg)}
.oa-ppic .oa-gcard-img{object-position:top center}
.oa-ppic-art{position:relative;display:flex;align-items:center;justify-content:center;width:100%;height:100%;overflow:hidden;background:var(--oa-wash);color:var(--oa-ink)}
.oa-ppic-art>.oa-tile-doodle{position:absolute;inset:0;width:100%;height:100%;opacity:.14;pointer-events:none}
.oa-ppic-art>svg:not(.oa-tile-doodle){position:relative}
:where(.oa-page)[data-theme=dark] .oa-ppic-art{background:color-mix(in srgb,var(--oa-ink) 36%,var(--oa-page-bg));color:var(--oa-wash)}
.oa-dialog .oa-pline{color:var(--oa-page-text-secondary);font-size:13px;line-height:19px}
.oa-scrim[data-panel=true]>.oa-dialog[data-panel=true]>.oa-gdetail{flex:1 1 auto;flex-direction:column;flex-wrap:nowrap;gap:0;min-height:0;margin:0;padding:0;overflow-y:auto}
.oa-dialog[data-panel=true] .oa-gdetail-media{flex:none;padding:16px}
.oa-dialog[data-panel=true] .oa-gshow-frame{height:auto;aspect-ratio:16/9}
.oa-dialog[data-panel=true] .oa-gdetail-art{min-height:0;aspect-ratio:16/9}
.oa-dialog[data-panel=true] .oa-gdetail-info{flex:none;gap:16px;padding:16px 16px 20px}
.oa-dialog[data-panel=true] .oa-gdetail-head{padding-right:0}
.oa-gdetail-pfoot .oa-gdetail-do{justify-content:stretch;max-width:none;margin:0}
.oa-gdetail-pfoot .oa-gdetail-do .oa-btn{flex:1 1 0;min-width:0;height:40px;font-size:14px}
.oa-gdetail-pfoot .oa-gdetail-do .oa-btn[data-primary=true]{flex-basis:100%;font-weight:600}
.oa-gdetail-pfoot>.oa-set-ext{align-self:flex-start}
.oa-dialog[data-panel=true] .oa-gadd-body{padding:16px}
.oa-dialog .oa-gadd-about{font-size:13px;line-height:19px}
.oa-dialog[data-panel=true] .oa-gadd-foot{margin-top:0;padding:14px 16px 18px;background:color-mix(in srgb,var(--oa-page-hover-bg) 45%,var(--oa-page-bg))}
.oa-dialog[data-panel=true] .oa-gadd-foot .oa-btn{flex:1 1 auto;height:40px}
`;

export const PAGE_CSS = `
.oa-page{position:relative;width:100%;min-width:0;height:100%;min-height:0;color:var(--oa-page-text-primary);background:var(--oa-page-bg);font-size:14px;line-height:1.6;display:flex;flex-direction:column;overflow:hidden}
.oa-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable}
.oa-content{max-width:1120px;margin:0 auto;padding:0 clamp(24px,4vw,48px) 56px}
.oa-heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 16px;padding-top:28px;margin-bottom:24px}
:where(.oa-page)[data-platform=darwin] .oa-heading{padding-top:calc(28px + var(--oa-page-top-clearance,0px))}
.oa-heading h1{margin:0;font-size:28px;font-weight:600;line-height:36px;letter-spacing:-.01em}
.oa-heading[data-tabs=true]{margin-bottom:12px}
.oa-tabbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin-bottom:24px}
.oa-tabs{display:flex;align-items:center;gap:24px;min-width:0}
.oa-tab{position:relative;padding:5px 0 9px;border:0;background:none;color:var(--oa-page-text-secondary);font:inherit;font-size:15px;line-height:22px;white-space:nowrap;cursor:pointer}
.oa-tab:hover,.oa-tab[aria-current=page]{color:var(--oa-page-text-primary)}
.oa-tab[aria-current=page]::after{content:"";position:absolute;left:0;right:0;bottom:0;height:2px;border-radius:1px;background:currentColor}
.oa-tab:focus-visible{outline:2px solid var(--oa-page-accent);outline-offset:2px;border-radius:4px}
.oa-title{display:flex;align-items:center;gap:8px;min-width:0}
.oa-version{position:relative;flex:none;display:inline-flex;align-items:center;height:20px;padding:0 7px;border:0;border-radius:10px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-tertiary);font:inherit;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;cursor:pointer}
.oa-version:hover{color:var(--oa-page-text-secondary)}
.oa-version[data-update=true],.oa-version[data-pending=true]{background:color-mix(in srgb,var(--oa-page-accent) 14%,transparent);color:var(--oa-page-accent);font-weight:500}
.oa-version[data-update=true]:hover,.oa-version[data-pending=true]:hover{background:color-mix(in srgb,var(--oa-page-accent) 20%,transparent);color:var(--oa-page-accent)}
.oa-version:focus-visible{outline:2px solid var(--oa-page-accent);outline-offset:2px}
.oa-version-dot{position:absolute;top:-1px;right:-1px;width:7px;height:7px;border-radius:50%;background:var(--oa-page-accent);box-shadow:0 0 0 2px var(--oa-page-bg,transparent)}
.oa-version[data-news=true] .oa-version-dot{background:var(--oa-page-text-tertiary)}
.oa-tools{display:flex;align-items:center;gap:4px;margin-left:auto}
.oa-tool{position:relative;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:0;border-radius:8px;background:none;color:var(--oa-page-text-secondary);cursor:pointer}
.oa-tool:hover,.oa-tool[aria-expanded=true]{background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary)}
.oa-tool[data-active=true]::after{content:"";position:absolute;top:6px;right:6px;width:6px;height:6px;border-radius:50%;background:var(--oa-page-accent)}
.oa-search{display:flex;align-items:center;gap:6px;width:min(240px,50vw);height:32px;padding:0 8px 0 10px;border:.5px solid var(--oa-page-border);border-radius:8px;color:var(--oa-page-text-tertiary)}
.oa-search:focus-within{border-color:var(--oa-page-accent)}
.oa-search input{flex:1;min-width:0;height:100%;border:0;padding:0;background:none;color:var(--oa-page-text-primary);font:inherit;font-size:13px;outline:none}
.oa-search input::placeholder{color:var(--oa-page-text-caption)}
.oa-search input::-webkit-search-cancel-button{display:none}
.oa-search button{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin-right:-4px;padding:0;border:0;border-radius:6px;background:none;color:inherit;cursor:pointer}
.oa-search button:hover{background:var(--oa-page-hover-bg)}
.oa-section-title{margin:0 0 12px;font-size:13px;font-weight:400;line-height:20px;color:var(--oa-page-text-tertiary)}
.oa-home-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;min-height:32px;margin:0 0 16px}
.oa-home-head h2{margin:0;font-size:17px;font-weight:600;line-height:24px}
.oa-home-count{color:var(--oa-page-text-tertiary);font-size:13px;line-height:20px;font-variant-numeric:tabular-nums}
.oa-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:14px 10px;margin:0 0 36px;padding:0;list-style:none}
.oa-tile-groups{display:flex;flex-wrap:wrap;gap:20px 28px;margin:0 0 36px}
.oa-tile-group{display:flex;flex-direction:column;min-width:0}
.oa-tile-group .oa-section-title{margin-bottom:10px}
.oa-tile-group .oa-tiles{display:flex;flex-wrap:wrap;gap:10px;margin:0}
.oa-tile-group .oa-tiles>li{width:112px}
.oa-tile{display:flex;flex-direction:column;gap:8px;width:100%;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.oa-tile-art{position:relative;display:flex;align-items:center;justify-content:center;aspect-ratio:10/7;border-radius:14px;overflow:hidden;background:var(--oa-wash);color:var(--oa-ink);transition:transform .2s cubic-bezier(.2,.7,.3,1),background-color .15s}
.oa-tile:hover .oa-tile-art,.oa-tile[data-peek=true] .oa-tile-art{transform:scale(1.03)}
.oa-tile:focus-visible{outline:none}
.oa-tile:focus-visible .oa-tile-art{outline:var(--oa-page-focus-ring-width,2px) solid var(--oa-page-focus-ring-color,var(--oa-page-accent));outline-offset:2px}
.oa-tile-art>svg{position:relative}
.oa-tile-art>.oa-tile-doodle{position:absolute;inset:0;width:100%;height:100%;opacity:.14;pointer-events:none}
.oa-tile-beta{position:absolute;top:6px;left:6px;padding:0 6px;border-radius:999px;background:#fff;box-shadow:0 0 0 .5px var(--oa-page-border-floating,rgba(0,0,0,.16));color:var(--oa-page-text-secondary);font-size:11px;line-height:16px}
.oa-tile-label{display:flex;flex-direction:column;padding-left:2px;font-size:14px;line-height:20px}
.oa-tile-state{display:inline-flex;align-items:center;gap:5px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:16px}
.oa-tile-state[data-state=failed]{color:var(--oa-page-danger)}
.oa-tile-state .oa-spinner{width:9px;height:9px;border-width:1.2px}
.oa-tile[data-missing=true] .oa-tile-art{background:color-mix(in srgb,var(--oa-wash) 45%,var(--oa-page-bg));color:color-mix(in srgb,var(--oa-ink) 55%,var(--oa-page-bg));box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--oa-ink) 22%,transparent)}
.oa-tile[data-missing=true]:hover .oa-tile-art,.oa-tile[data-missing=true][data-peek=true] .oa-tile-art{background:color-mix(in srgb,var(--oa-wash) 65%,var(--oa-page-bg))}
.oa-tile[data-missing=true] .oa-tile-doodle{opacity:.08}
.oa-tile[data-missing=true] .oa-tile-label{color:var(--oa-page-text-secondary)}
:where(.oa-page)[data-theme=dark] .oa-tile-art{background:color-mix(in srgb,var(--oa-ink) 36%,var(--oa-page-bg));color:var(--oa-wash)}
:where(.oa-page)[data-theme=dark] .oa-tile[data-missing=true] .oa-tile-art{background:color-mix(in srgb,var(--oa-ink) 16%,var(--oa-page-bg));color:color-mix(in srgb,var(--oa-wash) 55%,var(--oa-page-bg));box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--oa-wash) 18%,transparent)}
:where(.oa-page)[data-theme=dark] .oa-tile[data-missing=true]:hover .oa-tile-art,:where(.oa-page)[data-theme=dark] .oa-tile[data-missing=true][data-peek=true] .oa-tile-art{background:color-mix(in srgb,var(--oa-ink) 24%,var(--oa-page-bg))}
:where(.oa-page)[data-theme=dark] .oa-tile-art>.oa-tile-doodle{opacity:.12}
:where(.oa-page)[data-theme=dark] .oa-tile-beta{background:var(--oa-page-bg)}
.oa-peek{position:fixed;z-index:900;width:288px;max-width:calc(100vw - 16px);box-sizing:border-box;padding:16px;border:.5px solid var(--oa-page-border-floating,rgba(0,0,0,.16));border-radius:16px;background:var(--oa-page-bg);box-shadow:0 12px 32px -10px rgba(0,0,0,.22);color:var(--oa-page-text-primary);animation:oa-peek-in .14s ease-out}
.oa-peek-title{font-size:17px;line-height:24px}
.oa-peek-by{margin-top:2px;font-size:14px;line-height:20px;color:var(--oa-page-text-secondary)}
.oa-peek-about{margin:6px 0 0;font-size:14px;line-height:20px;color:var(--oa-page-text-secondary)}
.oa-peek-act{margin-top:14px;height:32px;padding:0 10px;border:0;border-radius:8px;background:color-mix(in srgb,var(--oa-page-text-primary) 6%,var(--oa-page-bg));color:var(--oa-page-text-primary);font:inherit;font-size:14px;cursor:pointer}
.oa-peek-act:hover{background:color-mix(in srgb,var(--oa-page-text-primary) 10%,var(--oa-page-bg))}
.oa-peek-act:focus-visible{outline:var(--oa-page-focus-ring-width,2px) solid var(--oa-page-focus-ring-color,var(--oa-page-accent));outline-offset:2px}
@keyframes oa-peek-in{from{opacity:0;transform:translateY(-4px)}}
.oa-dialog-head{display:flex;align-items:center;gap:12px;margin-bottom:12px}
.oa-dialog-head h2{margin:0}
.oa-dialog .oa-glyph{width:40px;height:40px}
.oa-dialog p[data-kind=error]{color:var(--oa-page-danger)}
.oa-dialog-status{display:flex;align-items:center;gap:8px}
.oa-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:20px;margin:0;padding:0;list-style:none}
.oa-item{position:relative;min-width:0}
.oa-card{display:flex;flex-direction:column;width:100%;padding:0;border:.5px solid var(--oa-page-border);border-radius:14px;overflow:hidden;background:var(--oa-page-bg);color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .15s}
.oa-item:hover .oa-card{background:var(--oa-page-hover-bg)}
.oa-card:disabled{cursor:progress}
.oa-card:focus-visible,.oa-row:focus-visible{outline:var(--oa-page-focus-ring-width,2px) solid var(--oa-page-focus-ring-color,var(--oa-page-accent));outline-offset:2px}
.oa-preview{position:relative;display:block;width:100%;aspect-ratio:2/1;overflow:hidden;background:color-mix(in srgb,var(--oa-tint) 16%,var(--oa-page-bg))}
.oa-sheet{position:absolute;left:12%;right:12%;top:13%;bottom:-8px;border-radius:8px 8px 0 0;overflow:hidden;background:var(--oa-page-bg);box-shadow:0 0 0 .5px var(--oa-page-border),0 6px 18px -8px rgba(0,0,0,.28);transition:transform .2s}
.oa-item:hover .oa-sheet{transform:translateY(-3px)}
.oa-sheet img{display:block;width:100%;height:100%;object-fit:cover;object-position:top center;user-select:none}
.oa-preview[data-stack=true] .oa-sheet{left:20%;right:20%}
.oa-preview[data-stack=true]::before{content:"";position:absolute;left:21%;right:19%;top:10%;bottom:-8px;border-radius:8px 8px 0 0;background:var(--oa-page-bg);box-shadow:0 0 0 .5px var(--oa-page-border);transform:rotate(1.6deg);transform-origin:bottom center}
.oa-paper{position:absolute;left:14%;right:14%;top:13%;bottom:-8px;border-radius:8px 8px 0 0;background:var(--oa-page-bg);box-shadow:0 0 0 .5px var(--oa-page-border),0 6px 18px -8px rgba(0,0,0,.25);padding:6% 7% 0;display:flex;flex-direction:column;gap:6px;overflow:hidden;transition:transform .2s}
.oa-item:hover .oa-paper{transform:translateY(-3px)}
.oa-paper-title{font-size:11px;line-height:1.35;font-weight:600;color:var(--oa-page-text-primary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.oa-line{height:5px;border-radius:3px;background:var(--oa-page-border)}
.oa-slide{position:absolute;left:14%;right:14%;top:13%;aspect-ratio:16/9;border-radius:6px;background:var(--oa-page-bg);box-shadow:0 0 0 .5px var(--oa-page-border),0 6px 18px -8px rgba(0,0,0,.25);display:flex;flex-direction:column;justify-content:center;gap:6px;padding:0 9%;transition:transform .2s}
.oa-item:hover .oa-slide{transform:translateY(-3px)}
.oa-slide .oa-paper-title{font-size:12px}
.oa-slide .oa-line{width:40%;background:var(--oa-tint);opacity:.55}
.oa-boards{display:flex;gap:6px;flex:1;margin-top:2px}
.oa-board{flex:1;border-radius:3px;background:color-mix(in srgb,var(--oa-tint) 18%,var(--oa-page-bg));box-shadow:0 0 0 .5px var(--oa-page-border)}
.oa-board:nth-child(2){flex:.7;margin-top:10%}
.oa-flow{display:block;width:100%;height:auto;margin-top:4px}
.oa-flow rect{fill:color-mix(in srgb,var(--oa-tint) 18%,var(--oa-page-bg));stroke:var(--oa-page-border);stroke-width:.5}
.oa-flow path{fill:none;stroke:var(--oa-tint);stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round}
.oa-cells{display:block;width:100%;height:auto;margin-top:4px}
.oa-cells path{fill:none;stroke:var(--oa-page-border);stroke-width:.75}
.oa-cells-head{fill:color-mix(in srgb,var(--oa-tint) 18%,var(--oa-page-bg))}
.oa-cells-pick{fill:none;stroke:var(--oa-tint);stroke-width:1.5}
.oa-swatches{display:flex;gap:4px}
.oa-swatch{width:16px;height:16px;border-radius:50%;background:var(--oa-tint)}
.oa-swatch:nth-child(2){opacity:.7}.oa-swatch:nth-child(3){opacity:.45}.oa-swatch:nth-child(4){opacity:.25}
.oa-specimen{font-size:20px;line-height:1;font-weight:600;color:var(--oa-page-text-secondary)}
.oa-kpis{display:flex;gap:5px}
.oa-kpi{flex:1;height:16px;border-radius:3px;box-shadow:0 0 0 .5px var(--oa-page-border)}
.oa-bars{display:flex;align-items:flex-end;gap:5px;height:34%;margin-top:2px}
.oa-bar{flex:1;border-radius:2px 2px 0 0;background:var(--oa-tint);opacity:.7}
.oa-film{position:absolute;left:14%;right:14%;top:13%;aspect-ratio:16/9;border-radius:6px;background:#1d1d1f;box-shadow:0 6px 18px -8px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;transition:transform .2s;color:#fff}
.oa-item:hover .oa-film{transform:translateY(-3px)}
.oa-film-bar{position:absolute;left:8%;right:8%;bottom:10%;height:3px;border-radius:2px;background:rgba(255,255,255,.25)}
.oa-film-bar::after{content:"";position:absolute;left:0;top:0;bottom:0;width:38%;border-radius:2px;background:var(--oa-tint)}
.oa-film-title{position:absolute;left:8%;right:8%;top:10%;font-size:10px;font-weight:600;color:rgba(255,255,255,.85);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.oa-busy{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:8px;background:color-mix(in srgb,var(--oa-page-bg) 70%,transparent);color:var(--oa-page-text-secondary);font-size:13px}
.oa-spinner{width:14px;height:14px;border-radius:50%;border:1.5px solid currentColor;border-right-color:transparent;animation:oa-spin .8s linear infinite}
@keyframes oa-spin{to{transform:rotate(360deg)}}
.oa-info{display:flex;align-items:center;gap:12px;min-width:0;padding:12px 14px}
.oa-glyph{flex:none;display:flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:9px;background:var(--oa-wash);color:var(--oa-ink)}
:where(.oa-page)[data-theme=dark] .oa-glyph{background:color-mix(in srgb,var(--oa-ink) 36%,var(--oa-page-bg));color:var(--oa-wash)}
.oa-menu-glyph{display:flex;color:var(--oa-ink)}
.oa-tile-icon{position:relative;display:block;flex:none;object-fit:contain;-webkit-user-drag:none}
:where(.oa-page)[data-theme=dark] .oa-menu-glyph{color:var(--oa-wash)}
.oa-text{display:flex;flex-direction:column;min-width:0;flex:1}
.oa-name{font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.oa-meta{color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.oa-actions{position:absolute;top:10px;right:10px;display:flex;align-items:center;gap:6px}
.oa-act{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:.5px solid var(--oa-page-border);border-radius:8px;background:var(--oa-page-bg);color:var(--oa-page-text-secondary);cursor:pointer;opacity:0;transition:opacity .12s}
.oa-act:hover{color:var(--oa-page-text-primary);background:color-mix(in srgb,var(--oa-page-text-primary) 6%,var(--oa-page-bg))}
.oa-item:hover .oa-act,.oa-item:focus-within .oa-act,.oa-act[aria-expanded=true],.oa-act[data-on=true]{opacity:1}
.oa-act[data-on=true]{color:var(--oa-page-text-primary)}
.oa-list{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.oa-list .oa-item{display:flex;align-items:center;border-radius:10px;padding-right:8px}
.oa-list .oa-item:hover,.oa-list .oa-item[data-menu=true]{background:var(--oa-page-hover-bg)}
.oa-row{display:flex;align-items:center;gap:12px;flex:1;min-width:0;padding:8px 10px;border:0;border-radius:10px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.oa-row:disabled{cursor:progress}
.oa-row .oa-name{flex:1;min-width:0}
.oa-row .oa-meta{flex:none;max-width:45%;margin-left:16px}
.oa-row-tools{flex:none;display:flex;align-items:center;gap:2px;margin-left:4px;color:var(--oa-page-text-tertiary)}
.oa-shared{display:inline-flex;align-items:center;margin-right:6px;color:var(--oa-page-text-tertiary)}
.oa-card .oa-shared{height:12px;vertical-align:-2px}
.oa-shared[data-copy=problem]{color:var(--oa-set-warning)}
.oa-tool[data-busy=true] svg{animation:oa-spin 1s linear infinite}
@media (prefers-reduced-motion:reduce){.oa-tool[data-busy=true] svg{animation:none}}
.oa-list .oa-act{width:28px;height:28px;border:0;background:none}
.oa-list .oa-act:hover{background:color-mix(in srgb,var(--oa-page-text-primary) 8%,transparent)}
.oa-list .oa-act-more{opacity:1}
@media (max-width:560px){.oa-row .oa-meta{display:none}}
.oa-menu{position:fixed;z-index:1000;min-width:200px;padding:6px;border:.5px solid var(--oa-page-border);border-radius:12px;background:var(--oa-page-bg);box-shadow:0 8px 28px -6px rgba(0,0,0,.28);font-size:14px}
.oa-menu-item{display:flex;align-items:center;gap:10px;width:100%;min-height:34px;padding:5px 10px;border:0;border-radius:8px;background:none;color:var(--oa-page-text-primary);font:inherit;text-align:left;white-space:nowrap;cursor:pointer}
.oa-menu-item:hover,.oa-menu-item:focus-visible,.oa-menu-item[aria-expanded=true]{background:var(--oa-page-hover-bg);outline:none}
.oa-menu-item[aria-disabled=true]{color:var(--oa-page-text-caption);cursor:default}
.oa-menu-item[data-danger=true]{color:var(--oa-page-danger)}
.oa-menu-item svg{flex:none}
.oa-menu-value{margin-left:16px;color:var(--oa-page-text-tertiary)}
.oa-menu-count{margin-left:16px;color:var(--oa-page-text-tertiary);font-variant-numeric:tabular-nums}
.oa-menu-key{margin-left:20px;color:var(--oa-page-text-tertiary);font:inherit;font-size:12px}
.oa-menu-chev{margin-left:6px;color:var(--oa-page-text-tertiary)}
.oa-menu-row{position:relative}
.oa-submenu{position:absolute;box-sizing:border-box;left:calc(100% + 12px);top:-6px;max-height:calc(100vh - 16px);overflow-y:auto;z-index:1001;min-width:190px;padding:6px;border:.5px solid var(--oa-page-border);border-radius:12px;background:var(--oa-page-bg);box-shadow:0 8px 28px -6px rgba(0,0,0,.28)}
.oa-submenu[data-flip=true]{left:auto;right:calc(100% + 12px)}
.oa-check{flex:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border:1px solid var(--oa-page-border-strong);border-radius:5px;color:transparent}
.oa-check[data-on=true]{border-color:var(--oa-page-accent);background:var(--oa-page-accent);color:#fff}
${MOVE_DIALOG_CSS}
${START_FORM_CSS}
.oa-import:focus{outline:none}
.oa-dialog .oa-import-text{margin-bottom:14px}
.oa-dialog .oa-import-note{margin-top:8px;font-size:13px;line-height:18px}
.oa-dialog .oa-import-left{display:block;margin-top:4px}
.oa-dialog input:disabled{color:var(--oa-page-text-tertiary)}
.oa-btn[data-danger=true]{border:1px solid var(--oa-page-danger);background:color-mix(in srgb,var(--oa-page-danger) 10%,var(--oa-page-bg));color:var(--oa-page-danger)}
.oa-btn[data-danger=true]:hover{background:color-mix(in srgb,var(--oa-page-danger) 18%,var(--oa-page-bg))}
.oa-toast{position:absolute;left:50%;bottom:24px;z-index:900;display:flex;align-items:center;gap:10px;max-width:min(560px,calc(100% - 32px));padding:9px 10px 9px 14px;border:.5px solid var(--oa-page-border);border-radius:12px;background:var(--oa-page-bg);box-shadow:0 8px 28px -6px rgba(0,0,0,.28);transform:translateX(-50%);font-size:14px}
.oa-toast[data-kind=error]{color:var(--oa-page-danger)}
.oa-toast svg{flex:none}
.oa-toast-text{min-width:0;overflow-wrap:anywhere}
.oa-toast-undo{flex:none;padding:2px 8px;border:0;border-radius:6px;background:none;color:var(--oa-page-accent);font:inherit;font-weight:500;cursor:pointer}
.oa-toast-undo:hover{background:var(--oa-page-hover-bg)}
.oa-toast-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:none;color:var(--oa-page-text-tertiary);cursor:pointer}
.oa-toast-close:hover{background:var(--oa-page-hover-bg)}
.oa-empty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:56px 20px;text-align:center;color:var(--oa-page-text-tertiary)}
.oa-empty svg{color:var(--oa-page-text-caption);margin-bottom:4px}
.oa-empty h2{margin:0;font-size:14px;font-weight:500;color:var(--oa-page-text-secondary)}
.oa-empty p{margin:0;max-width:420px;font-size:13px;line-height:1.6}
.oa-retry{margin-top:8px;height:30px;padding:0 12px;border:.5px solid var(--oa-page-border);border-radius:15px;background:none;color:var(--oa-page-text-primary);font:inherit;font-size:13px;cursor:pointer}
.oa-retry:hover{background:var(--oa-page-hover-bg)}
.oa-skeleton .oa-card{cursor:default}
.oa-skeleton .oa-preview{background:var(--oa-page-skeleton-bg,var(--oa-page-hover-bg))}
.oa-skeleton .oa-line{width:60%;height:10px;margin:18px 14px}
.oa-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.oa-link{padding:0;border:0;background:none;color:var(--oa-page-accent);font:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.oa-folder-mark{flex:none;display:flex;align-items:center;justify-content:center;color:color-mix(in srgb,var(--oa-page-accent) 55%,var(--oa-page-bg))}
.oa-info>.oa-folder-mark,.oa-row>.oa-folder-mark{width:36px;height:36px}
.oa-empty .oa-folder-mark{margin-bottom:4px}
.oa-folder-card{position:relative}
.oa-folder-cells{box-sizing:border-box;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:repeat(2,minmax(0,1fr));gap:6px;width:100%;aspect-ratio:2/1;padding:12px;overflow:hidden;background:color-mix(in srgb,var(--oa-page-text-primary) 4%,var(--oa-page-bg))}
.oa-folder-cell{position:relative;display:flex;align-items:center;justify-content:center;min-width:0;min-height:0;border-radius:8px;overflow:hidden;background:var(--oa-page-bg);box-shadow:0 0 0 .5px var(--oa-page-border)}
.oa-folder-cell img{display:block;width:100%;height:100%;object-fit:cover;object-position:left top;user-select:none}
.oa-folder-cell[data-free]{background:none;box-shadow:none;border:1px dashed var(--oa-page-border-strong)}
.oa-folder-cell[data-more]{background:color-mix(in srgb,var(--oa-page-text-primary) 5%,var(--oa-page-bg));color:var(--oa-page-text-secondary);font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}
.oa-folder-cell-glyph{display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:7px;background:var(--oa-wash);color:var(--oa-ink)}
:where(.oa-page)[data-theme=dark] .oa-folder-cell-glyph{background:color-mix(in srgb,var(--oa-ink) 36%,var(--oa-page-bg));color:var(--oa-wash)}
:where(.oa-page)[data-theme=dark] .oa-folder-cells{background:color-mix(in srgb,var(--oa-page-text-primary) 6%,var(--oa-page-bg))}
:where(.oa-page)[data-theme=dark] .oa-folder-mark{color:color-mix(in srgb,var(--oa-page-accent) 70%,var(--oa-page-bg))}
/* While a card is dragged the pointer's hover shows no buttons, on it or on what it passes; a pinned mark stays. */
.oa-page[data-dragging=true] .oa-act:not([data-on=true]){opacity:0;pointer-events:none}
.oa-item[data-faded=true],.oa-item[data-drop=shut],.oa-crumb[data-drop=shut]{opacity:.4}
.oa-item[data-drop=over] .oa-card{box-shadow:inset 0 0 0 2px var(--oa-page-accent)}
.oa-item[data-drop=over] .oa-folder-card::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 24px -2px color-mix(in srgb,var(--oa-page-accent) 20%,transparent);pointer-events:none;animation:oa-glow .12s ease-out .1s both}
.oa-list .oa-item[data-drop=over]{box-shadow:inset 0 0 0 2px var(--oa-page-accent)}
.oa-crumb[data-drop=over] .oa-crumb-link{box-shadow:inset 0 0 0 2px var(--oa-page-accent);color:var(--oa-page-text-primary)}
@keyframes oa-glow{from{opacity:0}}
.oa-drag-pill{position:fixed;left:-200vw;top:0;z-index:-1;box-sizing:border-box;display:flex;align-items:center;gap:8px;min-width:240px;max-width:320px;padding:6px 12px 6px 6px;border:.5px solid var(--oa-page-border-floating,rgba(0,0,0,.16));border-radius:12px;background:var(--oa-page-bg);box-shadow:0 8px 24px -8px rgba(0,0,0,.28);color:var(--oa-page-text-primary);font-size:14px;line-height:20px;pointer-events:none}
.oa-drag-pill-icon{flex:none;display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:7px;background:var(--oa-wash,transparent);color:var(--oa-ink,currentColor)}
.oa-drag-pill[data-kind=folder] .oa-drag-pill-icon{background:none;color:color-mix(in srgb,var(--oa-page-accent) 55%,var(--oa-page-bg))}
.oa-drag-pill-icon svg{width:18px!important;height:18px!important}
.oa-drag-pill[data-kind=folder] .oa-drag-pill-icon svg{width:28px!important;height:28px!important}
.oa-drag-pill-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-path{min-width:0;padding-top:20px;overflow:hidden}
:where(.oa-page)[data-platform=darwin] .oa-path{padding-top:calc(20px + var(--oa-page-top-clearance,0px))}
.oa-path ol{display:flex;align-items:center;gap:2px;min-width:0;margin:0 0 0 -8px;padding:2px;list-style:none;white-space:nowrap}
.oa-crumb{flex:none;min-width:0;border-radius:8px}
.oa-crumb[data-current]{flex:0 1 auto;min-width:56px}
.oa-crumb-link{display:inline-flex;align-items:center;gap:4px;max-width:100%;height:28px;padding:0 8px;border:0;border-radius:8px;background:none;color:var(--oa-page-text-secondary);font:inherit;font-size:14px;cursor:pointer}
.oa-crumb-link:hover,.oa-crumb-link[aria-expanded=true]{background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary)}
.oa-crumb-link:focus-visible{outline:var(--oa-page-focus-ring-width,2px) solid var(--oa-page-focus-ring-color,var(--oa-page-accent));outline-offset:-2px}
.oa-crumb[data-current] .oa-crumb-link{color:var(--oa-page-text-primary)}
.oa-crumb-link svg{flex:none}
.oa-crumb-name{min-width:0;overflow:hidden;text-overflow:ellipsis}
.oa-crumb-slash{flex:none;padding:0 2px;color:var(--oa-page-text-tertiary)}
.oa-heading.oa-folder-heading{padding-top:12px}
.oa-folder-heading h1{min-width:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.oa-folder-heading h1:focus{outline:none}
.oa-tool[data-label=true]{width:auto;gap:4px;padding:0 8px 0 8px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary)}
.oa-tool[data-label=true]:hover,.oa-tool[data-label=true][aria-expanded=true]{background:color-mix(in srgb,var(--oa-page-text-primary) 10%,var(--oa-page-bg))}
.oa-tool-text{font-size:14px;font-weight:500;line-height:20px}
.oa-found+.oa-found{margin-top:28px}
.oa-act[data-static]{cursor:default;pointer-events:none}
.oa-submenu.oa-move-panel{min-width:240px;max-width:320px}
.oa-move-search{padding:2px 2px 6px}
.oa-move-search input{box-sizing:border-box;width:100%;height:30px;padding:0 8px;border:.5px solid var(--oa-page-border);border-radius:8px;background:none;color:var(--oa-page-text-primary);font:inherit;font-size:13px;outline:none}
.oa-move-search input:focus{border-color:var(--oa-page-accent)}
.oa-move-search input::placeholder{color:var(--oa-page-text-caption)}
.oa-move-list{max-height:min(320px,50vh);overflow:auto}
.oa-move-item{padding-left:calc(10px + var(--oa-level,0) * 14px)}
.oa-move-item[aria-disabled=true]{color:var(--oa-page-text-caption);cursor:default}
.oa-move-item[aria-disabled=true]:hover{background:none}
.oa-move-item[aria-disabled=true]:focus-visible{background:var(--oa-page-hover-bg)}
.oa-folder-access{display:inline-flex;vertical-align:-3px;margin-left:6px;color:var(--oa-page-text-tertiary)}
.oa-access-badge{flex:none;display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:10px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-tertiary);font-size:12px;line-height:20px;white-space:nowrap}
@media (prefers-reduced-motion:reduce){.oa-item[data-drop=over] .oa-folder-card::after{animation:none}.oa-sheet,.oa-paper,.oa-slide,.oa-film,.oa-act,.oa-tile-art,.oa-card{transition:none}.oa-tile:hover .oa-tile-art,.oa-tile[data-peek=true] .oa-tile-art{transform:none}.oa-peek{animation:none}.oa-spinner{animation-duration:2s}}
.oa-notes{display:flex;flex-direction:column;gap:12px;align-items:flex-start}
.oa-release{align-self:stretch;min-width:0}
.oa-release-head{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin:0 0 4px;font-size:14px;font-weight:600;line-height:22px;color:var(--oa-page-text-primary)}
.oa-release-date{font-weight:400;color:var(--oa-page-text-tertiary);font-size:12px}
.oa-release-summary{margin:0 0 6px;color:var(--oa-page-text-primary);font-size:13px;line-height:20px;overflow-wrap:anywhere}
.oa-release-section{margin-top:6px}
.oa-release-section h4{margin:0 0 2px;font-size:12px;font-weight:500;line-height:18px;color:var(--oa-page-text-tertiary)}
.oa-release-section ul{margin:0;padding-left:18px;color:var(--oa-page-text-secondary);font-size:13px;line-height:20px}
.oa-release-section li{overflow-wrap:anywhere}
.oa-release-section li+li{margin-top:2px}
.oa-release code{padding:0 4px;border-radius:4px;background:color-mix(in srgb,var(--oa-page-text-primary) 8%,transparent);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.oa-release strong{font-weight:600;color:var(--oa-page-text-primary)}
.oa-release a{color:var(--oa-page-accent)}
.oa-news-upcoming{display:flex;flex-direction:column;align-items:flex-start;gap:8px;margin-top:10px;padding-top:10px;border-top:.5px solid var(--oa-page-border)}
.oa-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:4px 8px;margin-top:40px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-dialog[data-wide=true]{width:min(640px,100%);display:flex;flex-direction:column;max-height:min(720px,calc(100vh - 48px))}
.oa-dialog[data-wide=true]>.oa-set-dialog-body{flex:1 1 auto;min-height:0;overflow-y:auto;margin:0 -20px;padding:2px 20px}
.oa-dialog[data-wide=true]>.oa-set-note,.oa-dialog[data-wide=true]>.oa-set-approval{flex:none;margin-top:12px}
.oa-changelog{flex:1;min-height:0;overflow:auto;margin:0 -20px;padding:0 20px}
.oa-changelog .oa-release+.oa-release{padding-top:12px;border-top:.5px solid var(--oa-page-border)}
.oa-ver-panel{flex:none;display:flex;flex-direction:column;gap:10px;margin:0 0 14px;padding:12px 14px;border:.5px solid var(--oa-page-border);border-radius:10px;background:var(--oa-page-hover-bg)}
.oa-ver-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:8px 12px}
.oa-ver-info{flex:1 1 200px;min-width:0;display:flex;flex-direction:column;gap:2px}
.oa-ver-title{font-size:13px;font-weight:600;line-height:18px;color:var(--oa-page-text-primary)}
.oa-ver-status{display:inline-flex;align-items:center;gap:6px;font-size:13px;line-height:18px;color:var(--oa-page-text-secondary);overflow-wrap:anywhere}
.oa-ver-status[data-tone=accent]{color:var(--oa-page-accent);font-weight:500}
.oa-ver-status[data-tone=success]{color:var(--oa-set-success)}
.oa-ver-status[data-tone=danger]{color:var(--oa-page-danger)}
.oa-ver-meta{font-size:12px;line-height:16px;color:var(--oa-page-text-tertiary)}
.oa-ver-actions{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.oa-ver-policy{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;padding-top:10px;border-top:.5px solid var(--oa-page-border)}
.oa-ver-policy-text{flex:1 1 180px;min-width:0;display:flex;flex-direction:column;gap:2px}
.oa-ver-policy-label{font-size:13px;font-weight:500;line-height:18px;color:var(--oa-page-text-primary)}
.oa-btn-link{display:inline-flex;align-items:center;text-decoration:none;margin-right:auto}
.oa-page{--oa-set-success:var(--oa-page-success,#1f8a4c);--oa-set-warning:var(--oa-page-warning,#b26b00)}
:where(.oa-page)[data-theme=dark]{--oa-set-success:var(--oa-page-success,#4cc38a);--oa-set-warning:var(--oa-page-warning,#e0a43c)}
:where(.oa-page)[data-theme=dark] .oa-set{color-scheme:dark}
.oa-set-layout{display:flex;align-items:flex-start;gap:32px}
.oa-set-nav{position:sticky;top:16px;flex:none;display:flex;flex-direction:column;gap:2px;width:200px}
:where(.oa-page)[data-platform=darwin] .oa-set-nav{top:calc(16px + var(--oa-page-top-clearance,0px))}
.oa-set-nav-item{display:flex;align-items:center;gap:10px;width:100%;height:32px;padding:0 10px;border:0;border-radius:8px;background:none;color:var(--oa-page-text-secondary);font:inherit;font-size:14px;line-height:20px;text-align:left;white-space:nowrap;cursor:pointer}
.oa-set-nav-item svg{flex:none}
.oa-set-nav-item span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.oa-set-nav-item:hover{background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary)}
.oa-set-nav-item[aria-current=page]{background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary);font-weight:500}
.oa-set[data-narrow=true] .oa-set-layout{flex-direction:column;align-items:stretch;gap:20px}
.oa-set[data-narrow=true] .oa-set-nav{position:static;flex-direction:row;gap:6px;width:auto;margin:0 -4px;padding:0 4px 2px;overflow-x:auto;scrollbar-width:none}
.oa-set[data-narrow=true] .oa-set-nav::-webkit-scrollbar{display:none}
.oa-set[data-narrow=true] .oa-set-nav-item{flex:none;width:auto;height:30px;padding:0 12px;border:.5px solid var(--oa-page-border);border-radius:15px;gap:6px}
.oa-set[data-narrow=true] .oa-set-nav-item[aria-current=page]{border-color:transparent}
.oa-set-main{flex:1;min-width:0;max-width:720px}
.oa-set-section-head{margin:0 0 20px}
.oa-set-section-head h2{margin:0;font-size:16px;font-weight:500;line-height:24px}
.oa-set-section-head p{margin:2px 0 0;color:var(--oa-page-text-tertiary);font-size:13px;line-height:20px}
.oa-set-stack{display:flex;flex-direction:column;gap:24px;min-width:0}
.oa-set-stack>.oa-set-note{font-size:13px;line-height:20px}
.oa-set-group{min-width:0}
.oa-set-group-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;min-height:28px;margin:0 0 8px}
.oa-set-group-head h3{margin:0;min-width:0;color:var(--oa-page-text-tertiary);font-size:13px;font-weight:400;line-height:20px;overflow-wrap:anywhere}
.oa-set-group-action{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-left:auto}
.oa-set-group-action .oa-set-segmented button{height:24px;padding:0 10px;font-size:12px}
.oa-set-card{border:.5px solid var(--oa-page-border);border-radius:12px;background:var(--oa-page-bg)}
.oa-set-card>*+*{border-top:.5px solid var(--oa-page-border)}
.oa-set-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;min-width:0;padding:12px 16px}
.oa-set-row-text{flex:1 1 220px;display:flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0}
.oa-set-row-control{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px;max-width:100%;margin-left:auto}
.oa-set-label{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 8px;max-width:100%;color:var(--oa-page-text-primary);font-size:14px;line-height:20px;overflow-wrap:anywhere}
.oa-set-hint{display:block;max-width:100%;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.oa-set-hint .oa-set-inline{margin-right:12px}
.oa-set-hint [data-tone=warning],.oa-set-picker-status [data-tone=warning]{color:var(--oa-set-warning)}
.oa-set-muted{color:var(--oa-page-text-tertiary);font-weight:400}
.oa-set-faint{color:var(--oa-page-text-caption)}
.oa-set-inline{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 6px;vertical-align:middle}
.oa-set-wrap{overflow-wrap:anywhere;word-break:break-word}
.oa-set-clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.oa-set-code,.oa-set-copy code,.oa-set-pre,.oa-set-picker-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.oa-set-code{padding:0 5px;border-radius:4px;background:var(--oa-page-hover-bg);font-size:12px}
.oa-set-note .oa-set-code{white-space:nowrap}
.oa-set-loading{display:flex;align-items:center;gap:8px;margin:0;color:var(--oa-page-text-tertiary);font-size:13px;line-height:20px}
.oa-set-note{margin:0;max-width:100%;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.oa-set-note[data-tone=success]{color:var(--oa-set-success)}
.oa-set-note[data-tone=warning]{color:var(--oa-set-warning)}
.oa-set-note[data-tone=danger]{color:var(--oa-page-danger)}
.oa-set-tags{display:flex;flex-wrap:wrap;gap:4px}
.oa-set-tag{display:inline-flex;align-items:center;max-width:100%;height:20px;padding:0 7px;border-radius:10px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-secondary);font-size:12px;font-weight:400;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.oa-set-tag[data-tone=accent]{background:color-mix(in srgb,var(--oa-page-accent) 12%,transparent);color:var(--oa-page-accent)}
.oa-set-tag[data-tone=warning]{background:color-mix(in srgb,var(--oa-set-warning) 14%,transparent);color:var(--oa-set-warning)}
.oa-set-btn{display:inline-flex;flex:none;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 10px;border:.5px solid var(--oa-page-border-strong);border-radius:8px;background:transparent;color:var(--oa-page-text-primary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer}
.oa-set-btn svg{flex:none}
.oa-set-btn .oa-spinner{width:11px;height:11px;border-width:1.3px}
.oa-set-btn:hover:not(:disabled){background:var(--oa-page-hover-bg)}
.oa-set-btn:disabled{color:var(--oa-page-text-caption);cursor:default}
.oa-set-btn[data-variant=primary]{border-color:transparent;background:var(--oa-page-accent);color:#fff}
.oa-set-btn[data-variant=primary]:hover:not(:disabled){background:var(--oa-page-accent);filter:brightness(1.08)}
.oa-set-btn[data-variant=primary]:disabled{background:var(--oa-page-hover-bg);color:var(--oa-page-text-caption)}
.oa-set-btn[data-variant=quiet]{border-color:transparent;color:var(--oa-page-text-secondary)}
.oa-set-btn[data-variant=quiet]:hover:not(:disabled){color:var(--oa-page-text-primary)}
.oa-set-btn[data-variant=danger]{color:var(--oa-page-danger)}
.oa-set-btn[data-variant=danger]:hover:not(:disabled){background:color-mix(in srgb,var(--oa-page-danger) 10%,transparent)}
.oa-set-btn[data-variant=quiet]:disabled,.oa-set-btn[data-variant=danger]:disabled{color:var(--oa-page-text-caption)}
.oa-set-icon-btn{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:none;color:var(--oa-page-text-tertiary);cursor:pointer}
.oa-set-icon-btn:hover:not(:disabled){background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary)}
.oa-set-icon-btn:disabled{opacity:.5;cursor:default}
.oa-set-switch{position:relative;flex:none;width:32px;height:18px;padding:0;border:0;border-radius:9px;background:var(--oa-page-border-strong);cursor:pointer;transition:background-color .15s}
.oa-set-switch>span{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}
.oa-set-switch[aria-checked=true]{background:var(--oa-page-accent)}
.oa-set-switch[aria-checked=true]>span{transform:translateX(14px)}
.oa-set-switch:disabled{opacity:.5;cursor:default}
.oa-set-segmented{display:inline-flex;flex:none;max-width:100%;padding:2px;border-radius:9px;background:var(--oa-page-hover-bg);overflow-x:auto}
.oa-set-segmented button{flex:none;height:28px;padding:0 14px;border:0;border-radius:7px;background:transparent;color:var(--oa-page-text-secondary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer}
.oa-set-segmented button:hover:not(:disabled){color:var(--oa-page-text-primary)}
.oa-set-segmented button[aria-checked=true]{background:var(--oa-page-bg);color:var(--oa-page-text-primary);box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 1px 2px rgba(0,0,0,.1)}
:where(.oa-page)[data-theme=dark] .oa-set-segmented button[aria-checked=true]{background:color-mix(in srgb,var(--oa-page-text-primary) 16%,var(--oa-page-bg))}
.oa-set-segmented button:disabled{opacity:.55;cursor:default}
.oa-set-input,.oa-set-select{box-sizing:border-box;min-width:0;height:32px;padding:0 10px;border:.5px solid var(--oa-page-border-strong);border-radius:8px;background-color:var(--oa-page-bg);color:var(--oa-page-text-primary);font:inherit;font-size:13px;line-height:20px;outline:none}
.oa-set-input{width:100%}
.oa-set-input::placeholder{color:var(--oa-page-text-caption)}
.oa-set-select{max-width:100%;padding-right:28px;appearance:none;-webkit-appearance:none;background-image:linear-gradient(45deg,transparent 50%,var(--oa-page-text-tertiary) 50%),linear-gradient(135deg,var(--oa-page-text-tertiary) 50%,transparent 50%);background-position:calc(100% - 15px) 55%,calc(100% - 11px) 55%;background-size:4px 4px;background-repeat:no-repeat;text-overflow:ellipsis;cursor:pointer}
.oa-set-select:disabled{color:var(--oa-page-text-caption);cursor:default}
.oa-set-input:focus,.oa-set-select:focus,.oa-set-picker-field[aria-expanded=true]{border-color:var(--oa-page-accent);box-shadow:0 0 0 .5px var(--oa-page-accent)}
.oa-set-input[aria-invalid=true]{border-color:var(--oa-page-danger);box-shadow:0 0 0 .5px var(--oa-page-danger)}
.oa-set-number{width:120px;text-align:right;font-variant-numeric:tabular-nums}
:is(.oa-set-btn,.oa-set-icon-btn,.oa-set-switch,.oa-set-nav-item,.oa-set-segmented button,.oa-set-sort,.oa-set-link,.oa-set-ext,.oa-set-picker-field):focus-visible{outline:var(--oa-page-focus-ring-width,2px) solid var(--oa-page-focus-ring-color,var(--oa-page-accent));outline-offset:2px}
.oa-set-form{flex:1 1 100%;align-self:stretch;display:flex;flex-direction:column;gap:12px;min-width:0}
.oa-set-form-title{font-size:14px;font-weight:500;line-height:20px}
.oa-set-form-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px}
.oa-set-form-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px}
.oa-set-push{margin-right:auto}
.oa-set-well{display:flex;flex-direction:column;gap:10px;padding:12px;border-radius:10px;background:var(--oa-page-hover-bg)}
.oa-set-site .oa-set-row-control{gap:8px}
.oa-set-approval{flex:1 1 100%;margin-top:6px}
.oa-set-approval-code{align-self:flex-start;padding:4px 10px;border-radius:8px;background:var(--oa-page-bg);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:18px;font-weight:500;letter-spacing:.08em;line-height:28px}
.oa-set-site-head{display:flex;align-items:center;gap:12px;min-width:0}
.oa-set-site-icon{flex:none;border-radius:8px;object-fit:cover;color:var(--oa-page-accent)}
.oa-set-site-title{display:flex;flex-direction:column;min-width:0}
.oa-set-links{display:flex;flex-wrap:wrap;gap:4px 16px}
.oa-set-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.oa-set-field>.oa-set-segmented{align-self:flex-start}
.oa-set-field-label{color:var(--oa-page-text-secondary);font-size:13px;font-weight:500;line-height:18px}
.oa-set-check{display:flex;align-items:flex-start;gap:8px;cursor:pointer}
.oa-set-check input{flex:none;width:auto;height:auto;margin:2px 0 0;padding:0;border:0;border-radius:0;accent-color:var(--oa-page-accent)}
.oa-set-check>span{display:flex;flex-direction:column;min-width:0}
.oa-set-inline-field{display:flex;align-items:center;gap:8px}
.oa-set-inline-field .oa-set-input{flex:1}
.oa-set-fieldset{display:flex;flex-direction:column;gap:6px;min-width:0;margin:0;padding:0;border:0}
.oa-set-fieldset>legend{padding:0;margin-bottom:6px}
.oa-set-checks{display:flex;flex-wrap:wrap;gap:6px 16px}
.oa-set-media-audio{display:block;width:100%;max-width:320px;height:32px}
.oa-set-media-thumb{display:block;max-width:160px;max-height:120px;border:.5px solid var(--oa-page-border);border-radius:8px;object-fit:contain;background:var(--oa-page-hover-bg)}
.oa-set-picker{position:relative;min-width:0}
.oa-set-picker-field{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:.5px solid var(--oa-page-border-strong);border-radius:8px;background:var(--oa-page-bg);color:var(--oa-page-text-primary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}
.oa-set-picker-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-set-picker-text[data-empty=true]{color:var(--oa-page-text-caption)}
.oa-set-picker-id{flex:none;max-width:45%;overflow:hidden;color:var(--oa-page-text-tertiary);font-size:11px;text-overflow:ellipsis;white-space:nowrap}
.oa-set-picker-chev{flex:none;display:inline-flex;color:var(--oa-page-text-tertiary)}
.oa-set-picker-pop{position:absolute;z-index:50;top:calc(100% + 4px);left:0;right:0;min-width:240px;display:flex;flex-direction:column;overflow:hidden;border:.5px solid var(--oa-page-border-floating,var(--oa-page-border));border-radius:10px;background:var(--oa-page-bg);box-shadow:0 8px 28px -6px rgba(0,0,0,.28)}
.oa-set-picker-search{display:flex;align-items:center;gap:6px;height:34px;padding:0 10px;border-bottom:.5px solid var(--oa-page-border);color:var(--oa-page-text-tertiary)}
.oa-set-picker-search input{flex:1;min-width:0;height:100%;padding:0;border:0;background:none;color:var(--oa-page-text-primary);font:inherit;font-size:13px;outline:none}
.oa-set-picker-search input::placeholder{color:var(--oa-page-text-caption)}
.oa-set-picker-status{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px;padding:2px 6px 2px 10px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-set-picker-status [role=status]{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow-wrap:anywhere}
.oa-set-picker-status .oa-spinner{width:10px;height:10px;border-width:1.2px}
.oa-set-picker-list{max-height:240px;overflow:auto;padding:4px}
.oa-set-picker-row{display:flex;align-items:center;gap:8px;min-height:30px;padding:4px 8px;border-radius:6px;font-size:13px;line-height:18px;cursor:pointer}
.oa-set-picker-row[data-active=true]{background:var(--oa-page-hover-bg)}
.oa-set-picker-tick{flex:none;display:inline-flex;width:12px;color:var(--oa-page-accent)}
.oa-set-picker-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-set-picker-name[data-muted=true]{color:var(--oa-page-text-tertiary)}
.oa-set-picker-none{padding:10px;color:var(--oa-page-text-tertiary);font-size:13px;text-align:center}
.oa-set-copy{display:flex;align-items:flex-start;gap:8px;padding:4px 4px 4px 12px;border-radius:8px;background:var(--oa-page-hover-bg)}
.oa-set-copy code{flex:1;min-width:0;padding:5px 0;font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}
.oa-set-copy[data-ready="false"] code{color:var(--oa-page-text-tertiary)}
textarea.oa-set-input.oa-set-textarea{height:auto;min-height:72px;padding:8px 10px;line-height:20px;resize:vertical;font:inherit;font-size:13px}
.oa-set-card>.oa-set-table-wrap{border-radius:12px}
.oa-set-table-wrap{overflow-x:auto}
.oa-set-table{width:100%;border-collapse:collapse;font-size:13px;line-height:18px}
.oa-set-table th{padding:10px 12px;border-bottom:.5px solid var(--oa-page-border);color:var(--oa-page-text-tertiary);font-size:12px;font-weight:400;text-align:left;white-space:nowrap}
.oa-set-table td{padding:10px 12px;vertical-align:top}
.oa-set-table tbody tr+tr td{border-top:.5px solid var(--oa-page-border)}
.oa-set-table :is(th,td):first-child{padding-left:16px}
.oa-set-table :is(th,td):last-child{padding-right:16px}
.oa-set-table :is(th,td):nth-child(n+3){text-align:right}
.oa-set-table-title>*{display:block;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-set-sort{display:inline-flex;align-items:center;gap:4px;padding:0;border:0;background:none;color:inherit;font:inherit;cursor:pointer}
.oa-set-sort:hover,.oa-set-sort[data-on=true]{color:var(--oa-page-text-primary)}
.oa-set-link{padding:0;border:0;background:none;color:var(--oa-page-text-primary);font:inherit;text-align:left;cursor:pointer}
.oa-set-link:hover{color:var(--oa-page-accent);text-decoration:underline}
.oa-set-cell{display:inline-flex;flex-direction:column;align-items:flex-end;font-variant-numeric:tabular-nums;white-space:nowrap}
.oa-set-cell-media{max-width:18em;white-space:normal;text-align:right}
.oa-set-type{align-items:flex-start}
.oa-set-type .oa-set-row-control{padding-top:1px}
.oa-set-type-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:6px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-secondary)}
.oa-set-type-icon[data-builtin=true]{background:var(--oa-wash);color:var(--oa-ink)}
:where(.oa-page)[data-theme=dark] .oa-set-type-icon[data-builtin=true]{background:color-mix(in srgb,var(--oa-ink) 36%,var(--oa-page-bg));color:var(--oa-wash)}
.oa-set-type-name{min-width:0;overflow-wrap:anywhere}
.oa-set-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
.oa-set-ext{display:inline-flex;align-items:center;gap:4px;color:var(--oa-page-accent);font-size:12px;line-height:18px;text-decoration:none}
.oa-set-ext:hover{text-decoration:underline}
.oa-set-dialog-form{display:flex;flex-direction:column;gap:14px;margin-top:16px}
.oa-set-dialog-form .oa-dialog-actions{margin-top:6px}
.oa-set-preview{flex:1 1 auto;display:flex;flex-direction:column;gap:8px;min-height:0;margin:16px -20px 0;padding:0 20px;overflow:auto}
.oa-set-fact{display:grid;grid-template-columns:120px minmax(0,1fr);gap:12px;font-size:13px;line-height:20px}
.oa-set-fact>span:first-child{color:var(--oa-page-text-tertiary)}
.oa-set-fact>span:last-child{overflow-wrap:anywhere}
.oa-set-pre{max-height:240px;margin:0;padding:10px 12px;overflow:auto;border-radius:8px;background:var(--oa-page-hover-bg);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}
.oa-set-row .oa-set-pre{align-self:stretch}
.oa-dialog .oa-set-preview-name{color:var(--oa-page-text-primary);font-weight:600}
.oa-dialog .oa-set-hint,.oa-dialog .oa-set-note{margin:0;font-size:12px;line-height:18px}
.oa-dialog .oa-set-hint,.oa-dialog .oa-set-note[data-tone=info]{color:var(--oa-page-text-tertiary)}
.oa-dialog .oa-set-loading{color:var(--oa-page-text-tertiary);font-size:13px}
.oa-dialog .oa-set-input{height:32px;padding:0 10px;border:.5px solid var(--oa-page-border-strong);border-radius:8px;background-color:var(--oa-page-bg)}
.oa-dialog .oa-set-input:focus{border-color:var(--oa-page-accent)}
@media (prefers-reduced-motion:reduce){.oa-set-switch,.oa-set-switch>span{transition:none}}
.oa-dialog .oa-fs-intro{margin:0 0 14px;color:var(--oa-page-text-secondary);font-size:13px;line-height:20px}
.oa-fs-cards{display:flex;flex-direction:column;gap:12px;min-width:0}
.oa-fs-cards>.oa-set-card{margin:0}
.oa-fs-cards .oa-set-row{padding:10px 12px}
.oa-fs-site-on{min-width:0}
.oa-fs-site-on>*+*{border-top:.5px solid var(--oa-page-border)}
.oa-fs-site-on a.oa-set-btn{text-decoration:none}
.oa-fs-link-btn{padding:0;border:0;background:none;color:var(--oa-page-accent);font:inherit;font-size:inherit;cursor:pointer}
.oa-fs-link-btn:hover{text-decoration:underline}
.oa-fs-status{display:flex;align-items:center;gap:8px;margin:0;color:var(--oa-page-text-tertiary);font-size:13px}
.oa-fs-facts{display:flex;flex-direction:column;gap:12px;min-width:0;margin-top:12px;font-size:13px;line-height:20px}
.oa-fs-facts p{margin:0}
.oa-fs-facts .oa-set-card{margin:0}
.oa-fs-signin{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;background:var(--oa-page-hover-bg)}
.oa-fs-reasons{margin:4px 0 0;padding-left:18px;color:var(--oa-page-text-secondary);font-size:13px;line-height:20px}
.oa-fs-reasons li{overflow-wrap:anywhere}
.oa-fs-reason-title{color:var(--oa-page-text-primary);font-weight:500}
.oa-fs-people-add{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;align-items:center}
.oa-fs-people-add .oa-set-input{flex:1 1 180px;min-width:0}
.oa-fs-options .oa-set-row{padding:10px 12px}
.oa-fs-progress{display:flex;flex-direction:column;gap:6px;width:100%;min-width:0}
.oa-fs-bar{position:relative;display:block;height:4px;border-radius:2px;overflow:hidden;background:var(--oa-page-hover-bg)}
.oa-fs-bar>span{position:absolute;left:0;top:0;bottom:0;border-radius:2px;background:var(--oa-page-accent);transition:width .2s}
.oa-fs-link{display:flex;align-items:center;gap:6px;min-width:0;max-width:100%}
.oa-fs-url{min-width:0;overflow:hidden;color:var(--oa-page-accent);font-size:12px;line-height:18px;text-decoration:none;text-overflow:ellipsis;white-space:nowrap}
.oa-fs-url:hover{text-decoration:underline}
.oa-fs-excluded summary{color:var(--oa-page-text-secondary);font-size:12px;line-height:18px;cursor:pointer}
.oa-fs-excluded li{display:flex;align-items:center;gap:8px}
.oa-fs-strip{margin:0 0 16px;padding:12px 14px;border-radius:12px;background:color-mix(in srgb,var(--oa-page-accent) 7%,var(--oa-page-bg));box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--oa-page-accent) 30%,transparent);font-size:13px;line-height:20px}
.oa-fs-strip-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px}
.oa-fs-strip-text{flex:1;min-width:200px}
.oa-fs-strip-title{font-weight:500;overflow-wrap:anywhere}
.oa-fs-strip-hint{color:var(--oa-page-text-secondary);overflow-wrap:anywhere}
.oa-fs-strip-actions{flex:none;display:flex;flex-wrap:wrap;gap:8px}
.oa-fs-strip-list{display:flex;flex-direction:column;gap:2px;margin:8px 0 0;padding:0;list-style:none}
.oa-fs-strip-list li{display:flex;align-items:center;gap:8px;min-width:0;min-height:32px}
.oa-fs-strip-list .oa-fs-strip-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oa-fs-description{margin:-14px 0 20px;max-width:720px;color:var(--oa-page-text-secondary);font-size:14px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
.oa-fs-mark{display:inline-flex;align-items:center;gap:3px;padding:0 6px;border-radius:9px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-secondary);font-size:11px;line-height:18px;white-space:nowrap}
.oa-fs-mark[data-mark=home]{background:color-mix(in srgb,var(--oa-page-accent) 12%,var(--oa-page-bg));color:var(--oa-page-accent)}
.oa-fs-textarea{width:100%;min-height:120px;padding:8px 10px;border:.5px solid var(--oa-page-border-strong);border-radius:8px;background:var(--oa-page-bg);color:var(--oa-page-text-primary);font:inherit;font-size:14px;line-height:20px;resize:vertical;box-sizing:border-box}
.oa-fs-textarea:focus{outline:none;border-color:var(--oa-page-accent)}
.oa-dialog-actions .oa-fs-left{margin-right:auto}
.oa-fs-hint{margin:6px 0 0;color:var(--oa-page-text-tertiary);font-size:12px;line-height:18px}
.oa-fs-menu-about{display:block;margin-top:1px;color:var(--oa-page-text-tertiary);font-size:12px;line-height:16px;white-space:normal}
.oa-fs-follow-menu{max-width:300px}
.oa-fs-follow-menu .oa-menu-item{height:auto;white-space:normal;min-height:32px;padding-top:6px;padding-bottom:6px;align-items:flex-start}
@media (prefers-reduced-motion:reduce){.oa-fs-bar>span{transition:none}}
${GALLERY_CSS}
${NARROW_CSS}`;

/** The update panel's CSS (updates.tsx), and the tag the changelog puts beside a version. */
export const UPDATE_CSS = `
.oau-panel{margin:0 0 24px;padding:14px 16px;border-radius:12px;background:var(--oa-page-hover-bg);color:var(--oa-page-text-primary);font-size:13px;line-height:20px}
.oau-head{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px 16px}
.oau-head-text{flex:1;min-width:200px}
.oau-title{font-weight:500;overflow-wrap:anywhere}
.oau-text{color:var(--oa-page-text-secondary);overflow-wrap:anywhere}
.oau-actions{flex:none;display:flex;gap:8px}
.oa-snotice .oau-actions{margin-left:auto}
.oa-snotice .oa-btn{background:var(--oa-page-bg);box-shadow:inset 0 0 0 .5px var(--oa-page-border-strong,var(--oa-page-border))}
.oa-snotice .oa-btn:hover:not(:disabled){background:color-mix(in srgb,var(--oa-page-text-primary) 6%,var(--oa-page-bg))}
.oau-line{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin:0 0 20px;color:var(--oa-page-text-secondary);font-size:13px;line-height:20px}
.oau-show{padding:0;border:0;background:none;color:var(--oa-page-accent);font:inherit;cursor:pointer}
.oau-show:hover{text-decoration:underline}
.oau-tag{display:inline-flex;align-items:center;padding:0 8px;border-radius:9px;font-size:12px;line-height:20px;background:color-mix(in srgb,var(--oa-page-accent) 12%,transparent);color:var(--oa-page-accent)}
.oau-tag[data-tone="neutral"]{background:var(--oa-page-hover-bg);color:var(--oa-page-text-secondary)}
`;

/** Adds CSS to the document once; the returned function takes it away. */
export function injectStyles(id: string, css: string): () => void {
  if (typeof document === "undefined" || !css) return () => {};
  if (document.querySelector(`style[data-plugin-css="${id}"]`)) return () => {};
  const tag = document.createElement("style");
  tag.dataset.pluginCss = id;
  tag.textContent = css;
  document.head.appendChild(tag);
  return () => tag.remove();
}
