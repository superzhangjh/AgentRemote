import 'dart:convert';

/// HTML for controls owned by the Android shell. The page itself lives in a
/// WebView, so shell prompts use the same touch and visual language as CloudCLI.
String shellWebPanelHtml(Map<String, Object?> data) {
  final payload = jsonEncode(data).replaceAll('<', r'\u003c');
  return _html.replaceFirst('__PANEL_DATA__', payload);
}

const _html = r'''<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<style>
*{box-sizing:border-box}html,body{height:100%;margin:0;background:#f6f8fb;color:#1f2937;color-scheme:light}
body{font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans",sans-serif;-webkit-font-smoothing:antialiased}
main{height:100%;overflow:auto;padding:24px 16px;display:flex;align-items:center;justify-content:center}
.panel{width:min(100%,480px);max-height:100%;overflow:auto;background:#fff;border:1px solid #dfe6ef;border-radius:16px;box-shadow:0 12px 36px rgba(31,41,55,.06);padding:22px}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
h1{font-size:21px;font-weight:700;letter-spacing:-.4px;line-height:1.3;margin:0;color:#152033}p{margin:0 0 20px;color:#536176;white-space:pre-wrap;overflow-wrap:anywhere}
button,input{font:inherit;border-radius:12px}button{min-height:48px;padding:12px 14px;border:1px solid #dfe6ef;background:#f8fafc;color:#26364c;text-align:left;overflow-wrap:anywhere;touch-action:manipulation;cursor:pointer;transition:background .15s,border-color .15s}
button:active{background:#edf4fe;border-color:#1675df}button:focus-visible,input:focus-visible{outline:3px solid #1675df;outline-offset:3px}
button.primary{background:#1675df;color:#fff;border-color:#1675df;font-weight:600}
button.primary:active{background:#1264bf}button.danger{background:#fff8f7;border-color:#f1d4d0;color:#b42318}button.close{min-width:44px;min-height:44px;text-align:center;line-height:1;padding:8px;background:#fff;color:#536176}
.actions{display:flex;gap:10px}.actions button{flex:1;min-width:0;text-align:center}.list{display:grid;gap:10px}
.row{display:flex;gap:8px}.row button:first-child{flex:1;min-width:0}.row button:last-child{flex:0 0 48px;text-align:center}
small{display:block;color:#536176;font-size:13px;overflow-wrap:anywhere}.label{display:block;margin:0 0 8px;font-weight:600}
input{width:100%;height:52px;padding:12px 14px;background:#fff;border:1px solid #cbd5e1;color:#152033;margin-bottom:10px;font-size:16px}input::placeholder{color:#64748b}
.hint{margin:0 0 20px;font-size:13px;color:#536176}.footer{margin-top:20px;padding-top:20px;border-top:1px solid #e6edf5}
@media(max-height:550px){main{align-items:flex-start;padding-top:10px}.panel{max-height:none}}
@media(prefers-reduced-motion:reduce){button{transition:none}}
</style></head><body><main><div class="panel" id="app" role="dialog" aria-modal="true" aria-labelledby="panel-title"></div></main>
<script>
const data=__PANEL_DATA__;
const esc=value=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const button=(label,action,value='',tone='')=>`<button type="button" class="${tone}" data-action="${action}" data-value="${esc(value)}"${label==='✕'?` aria-label="${action==='remove'?'删除地址':'关闭面板'}"`:''}>${esc(label)}</button>`;
let title='',body='';
switch(data.type){
case 'confirm':
 title=data.title;
 body=`<p>${esc(data.message)}</p><div class="actions">${button('取消','close')}${button(data.confirmText||'确认','confirm','','primary')}</div>`;
 break;
case 'manual':
 title='添加 CloudCLI 地址';
 body=`<form id="address-form"><label class="label" for="address">服务地址</label><input id="address" type="url" inputmode="url" placeholder="http://192.168.1.2:3001" autocomplete="url"><p class="hint">Tailscale 可填写 HTTPS 域名或 100.x 地址</p><div class="actions">${button('取消','close')}<button class="primary" type="submit">连接</button></div></form>`;
 break;
case 'addresses':
 title='已保存的地址';
 body='<div class="list">'+(data.addresses||[]).map((a,i)=>`<div class="row">${button((a.active?'● ':'○ ')+a.host+' · '+a.url,'select',i)}${button('✕','remove',i,'danger')}</div>`).join('')+`</div><div class="list footer">${button('▣ 扫描二维码','scan')}${button('＋ 手动添加','manual')}</div>`;
 break;
case 'settings':
 title='后台与通知';
 body=`<div class="list">${button('后台通知与常驻连接：'+(data.notifications?'已开启':'已关闭'),'toggle')}${button('电池优化：'+(data.battery?'已允许后台运行':'前往系统设置'),'battery')}${button('系统通知权限','notificationSettings')}${button('重新构建并重启 CloudCLI','rebuild','','danger')}</div><p class="hint footer">通知只监听当前服务器；切换地址后会自动重连。</p>`;
 break;
case 'control':
 title='摇一摇控制台';
 body=`<div class="list">${button('切换服务器 · '+(data.host||'未连接'),'switchServer')}${button('扫描二维码','scan')}${button('手动添加地址','manual')}${button('后台与通知 · '+(data.notifications?'已开启':'未开启'),'settings')}${button('重新构建并重启 CloudCLI','rebuild','','danger')}</div>`;
 break;
}
document.getElementById('app').innerHTML=`<header><h1 id="panel-title">${esc(title)}</h1>${button('✕','close','','close')}</header>${body}`;
document.addEventListener('click',event=>{
 const target=event.target.closest('[data-action]');if(!target)return;
 AgentRemoteShell.postMessage(JSON.stringify({action:target.dataset.action,value:target.dataset.value}));
});
document.getElementById('address-form')?.addEventListener('submit',event=>{
 event.preventDefault();AgentRemoteShell.postMessage(JSON.stringify({action:'submit',value:document.getElementById('address').value}));
});
if(data.type==='manual')setTimeout(()=>document.getElementById('address').focus(),150);
</script></body></html>''';
