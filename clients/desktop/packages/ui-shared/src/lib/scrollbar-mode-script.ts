export const SCROLLBAR_PROBE_ATTRIBUTE = 'data-native-scrollbar-probe';

export const SCROLLBAR_PROBE_STYLE =
  'position:absolute;top:-9999px;left:-9999px;width:100px;height:100px;overflow:scroll;visibility:hidden';

export function buildScrollbarModeScript(): string {
  return `try{var r=document.documentElement,b=r.dataset.scrollbarBehavior;if(b==='always'||b==='scroll'||b==='hover'||b==='never'){r.dataset.scrollbars=b==='always'?'always':'overlay'}else if(document.body){var p=document.createElement('div');p.setAttribute(${JSON.stringify(
    SCROLLBAR_PROBE_ATTRIBUTE,
  )},'');p.style.cssText=${JSON.stringify(
    SCROLLBAR_PROBE_STYLE,
  )};document.body.appendChild(p);var w=p.offsetWidth-p.clientWidth;p.remove();r.dataset.scrollbars=w>0?'always':'overlay';if(w>0)r.style.setProperty('--canopy-native-scrollbar-width',w+'px')}}catch(e){}`;
}
