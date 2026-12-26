import re,pathlib,sys
w=pathlib.Path('worker.js');s=w.read_text()
s=re.sub(r'// RULES48_START.*?// RULES48_END\n?','',s,flags=re.S)
s=s.replace("if(['/rules-info','/rules-action','/admin-rules'].includes(path))return r48Handle(REQUEST,env,path);\n",'')
# remove any previous hook lines
s=re.sub(r"if\(\['/rules-info'[^\n]*r48Handle[^\n]*\n",'',s)
s=s.replace('try{await r48Cron(cfg)}catch(e){}','')
mod=pathlib.Path('rules48/worker-append.js').read_text()
mod=mod.replace('cfg.url','cfg.SUPABASE_URL').replace('cfg.key','cfg.SUPABASE_SERVICE_KEY')
mod=mod.replace('loadSettingsMap(cfg)','loadSettingsMap(cfg,{})')
mod=mod.replace('saveSetting(cfg,','saveSetting(cfg,{},')
mod=mod.replace('resolveProvider(cfg,','resolveProvider(cfg,{},')
mod=mod.replace('async function r48Cron(cfg){const settings','async function r48Cron(cfg){if(globalThis.__r48Last&&Date.now()-globalThis.__r48Last<3600e3)return{ok:true,skipped:true};globalThis.__r48Last=Date.now();const settings')
mod=mod.replace("const res=await providerCall(prov,{action:body.action,order:o.provider_order_id});return r48Json({ok:!!res.ok,provider_response:res.data||res.error||null})","try{const res=await providerCall(cfg,{action:body.action,order:o.provider_order_id},prov);return r48Json({ok:!(res&&res.error),provider_response:res})}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},502)}")
mod=mod.replace("const res=await providerCall(prov,{action:'add',service:cand.provider_service_id||cand.id,link:o.link,quantity:o.quantity});if(res&&res.ok&&res.data&&(res.data.order||res.data.id))","let res=null,resErr='';try{res=await providerCall(cfg,{action:'add',service:cand.provider_service_id||cand.id,link:o.link,quantity:o.quantity},prov)}catch(e){resErr=String(e&&e.message||e)}if(res&&(res.order||res.id))")
mod=mod.replace("String(res.data.order||res.data.id)","String(res.order||res.id)")
mod=mod.replace("String((res&&res.error)||'')","String(resErr||(res&&res.error)||'')")
mod=mod.replace("String((res&&res.error)||'error')","String(resErr||(res&&res.error)||'error')")
lines=[]
for line in mod.splitlines():
    if "method:'PATCH'" in line and 'body:{' in line:
        line=line.replace('body:{','body:JSON.stringify({')
        line=line.replace('}}).catch','})}).catch').replace('}});','})});')
    lines.append(line)
mod='\n'.join(lines)+'\n'
# hooks
m=re.search(r'async fetch\((\w+)',s)
req=m.group(1) if m else 'request'
anchor=re.search(r"[^\n]*depositsubmit[^\n]*\n",s)
if not anchor:
    print('ANCHOR deposit-submit not found');sys.exit(1)
hook=f"if(['/rules-info','/rules-action','/admin-rules'].includes(url.pathname))return r48Handle({req},env,url.pathname);\n"
s=s[:anchor.start()]+hook+s[anchor.start():]
if 'async function runOnce' in s:
    s=re.sub(r'(async function runOnce\([^)]*\)\s*\{)',r'\1try{await r48Cron(cfg)}catch(e){}',s,count=1)
else:
    print('runOnce anchor missing');sys.exit(1)
s=s.rstrip()+'\n'+mod
w.write_text(s)
# frontend
f=pathlib.Path('frontend/index.html');h=f.read_text()
h=re.sub(r'<script>/\*RULES48_FRONTEND_START.*?/\*RULES48_FRONTEND_END\*/</script>','',h,flags=re.S)
patch=pathlib.Path('rules48/frontend-patch.js').read_text()
if '</body>' not in h:
    print('no </body>');sys.exit(1)
h=h.replace('</body>','<script>'+patch+'</script></body>',1)
f.write_text(h)
# remove bogus favicon fallback copy
fav=pathlib.Path('frontend/favicon.ico')
if fav.exists() and fav.stat().st_size>100000:
    fav.unlink()
print('APPLY_OK req=',req,'worker',len(s),'frontend',len(h))

import urllib.request
for _a in ['og-image.png','_headers']:
    try:
        _d=urllib.request.urlopen('https://al-grow.pages.dev/'+_a,timeout=20).read()
        if len(_d)<400000:
            pathlib.Path('frontend/'+_a).write_bytes(_d);print('ASSET',_a,len(_d))
    except Exception as _e:
        print('ASSET_SKIP',_a,_e)


print('STORAGE_KEYS',sorted(set(re.findall(r"localStorage\.(?:getItem|setItem)\(['\"]([^'\"]+)",f.read_text())))[:40])
print('ACCESS_TOKEN_COUNT',f.read_text().count('access_token'),'CREATECLIENT',f.read_text().count('createClient'))
_w=pathlib.Path('worker.js');_s=_w.read_text();_s=_s.replace('return r48Handle(request,env,url.pathname);','return r48Handle(request,env,url.pathname).catch(e=>r48Json({ok:false,error:String(e&&e.message||e)},500));');_w.write_text(_s)

_t=f.read_text()
_old="function token(){for(let i=0;i<localStorage.length;i++){try{const v=JSON.parse(localStorage.getItem(localStorage.key(i)));const t=v&&(v.access_token||v.currentSession&&v.currentSession.access_token||v.session&&v.session.access_token);if(t)return t}catch(e){}}return null}"
_new='function token(){for(const st of [localStorage,sessionStorage]){for(let i=0;i<st.length;i++){const raw=st.getItem(st.key(i))||"";const m=raw.match(/access_token[^A-Za-z0-9_-]+([A-Za-z0-9._-]+)/);if(m&&m[1].length>20)return m[1]}}return null}'
_t=_t.replace(_old,_new)
f.write_text(_t);print('TOKEN_SCAN_FIXED',_old in _t)

_t=f.read_text()
_t=_t.replace('find(b=>/submit deposit/i.test(b.textContent))','find(b=>/deposit submit/i.test(b.textContent))')
_t=_t.replace("const file=document.querySelector('input[type=file]');if(file)file.required=true;","const file=document.querySelector('input[type=file]')||[...document.querySelectorAll('input')].find(i=>/screenshot/i.test(i.placeholder||''));")
_t=_t.replace('if(file&&!file.files.length)','if(file&&!((file.files&&file.files.length)||(file.value&&file.value.trim())))')
f.write_text(_t);print('DEPOSIT_SELECTORS_FIXED')
_h=pathlib.Path('frontend/index.html');_t=_h.read_text()
_t=_t.replace("find(b=>/place order/i.test(b.textContent))","find(b=>/^(submit|place order)$/i.test(b.textContent.trim())&&/order/i.test(location.hash))")
_t=_t.replace("const selects=document.querySelectorAll('select');const svc=selects[1]?selects[1].selectedOptions[0].textContent:'';","const dd=[...document.querySelectorAll('button')].filter(b=>/▾/.test(b.textContent));const svc=dd[1]?dd[1].textContent:'';")
_t=_t.replace("const s=selects[1]?selects[1].selectedOptions[0].textContent:'';","const s=dd[1]?dd[1].textContent:'';")
_t=_t.replace('selects.forEach','dd.forEach')
_t=_t.replace("const cat=selects[0]?selects[0].selectedOptions[0].textContent:'';const service=selects[1]?selects[1].selectedOptions[0].textContent:'';","const dd2=[...document.querySelectorAll('button')].filter(b=>/▾/.test(b.textContent));const cat=dd2[0]?dd2[0].textContent:'';const service=dd2[1]?dd2[1].textContent:'';")
_t=_t.replace('/username|link/i','/tiktok|instagram|youtube|facebook|username|link/i')
_t=_t.replace(r'/Min:\s*([0-9,]+)\s*Max:\s*([0-9,]+)/i',r'/Minimum:\s*([0-9,]+)[\s\S]*?Maximum:\s*([0-9,]+)/i')
_h.write_text(_t);print('FRONTEND_SELECTORS_FIXED')
_h=pathlib.Path('frontend/index.html');
