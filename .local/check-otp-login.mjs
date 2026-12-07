import { chromium } from '../frontend/node_modules/playwright-core/index.mjs';
import { createHash, randomBytes, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
function otp(secret, counter) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret.replace(/=+$/, '').toUpperCase()].map(c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const time = Buffer.alloc(8); time.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(time).digest();
  const offset = digest.at(-1) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}
assert.equal(otp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082');
const accounts = JSON.parse(readFileSync(new URL('demo-accounts.json', import.meta.url))).accounts;
const browser = await chromium.launch({executablePath:'/usr/bin/chromium',headless:true});
try {
 for(const account of accounts){
  const context = await browser.newContext();
  const page = await context.newPage();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  let resolveCallback;
  const callback = new Promise(resolve => {resolveCallback = resolve;});
  await page.route(url => url.hostname === 'oauth.pstmn.io' && url.pathname.startsWith('/v1/callback'), async route=>{
   resolveCallback(new URL(route.request().url()));
   await route.fulfill({status:200,contentType:'text/plain',body:'Local authentication check complete.'});
  });
  const params=new URLSearchParams({client_id:'exam-postman',redirect_uri:'https://oauth.pstmn.io/v1/callback',response_type:'code',scope:'openid',code_challenge:challenge,code_challenge_method:'S256',state,prompt:'login'});
  await page.goto('http://localhost:8081/realms/exams/protocol/openid-connect/auth?'+params);
  await page.locator('#username').fill(account.username);
  await page.locator('#kc-login').click();
  await page.locator('#password').fill(account.password);
  await page.locator('#kc-login').click();
  await page.locator('#otp').waitFor();
  // Use the middle of a time step so a zero-window realm cannot reject a boundary-crossing code.
  const remaining=30000-Date.now()%30000;
  if(remaining<5000) await new Promise(resolve=>setTimeout(resolve,remaining+1000));
  await page.locator('#otp').fill(otp(account.totp_secret,Math.floor(Date.now()/30000)));
  await page.locator('#kc-login').click();
  let result=await Promise.race([callback,new Promise(resolve=>setTimeout(()=>resolve(null),12000))]);
  if(!result){
   const redirected = new URL(page.url());
   if(redirected.hostname === 'oauth.pstmn.io' && redirected.searchParams.has('code')) result=redirected;
   else if(redirected.hostname === 'oauth.pstmn.io' && redirected.hash.includes('code=')){ redirected.search=redirected.hash.slice(1); result=redirected; }
  }
  if(!result){
   const message=await page.locator('#input-error-otp-code, #input-error, .alert-error, #kc-error-message').allTextContents();
   console.log(JSON.stringify({account:account.username,accepted:false,error:message.join(' ').trim(),pageOrigin:new URL(page.url()).origin,pagePath:new URL(page.url()).pathname,pageText:(await page.locator('body').innerText()).slice(0,1200)}));
  }else{
   assert.equal(result.searchParams.get('state'),state);
   const response=await fetch('http://localhost:8081/realms/exams/protocol/openid-connect/token',{method:'POST',body:new URLSearchParams({grant_type:'authorization_code',client_id:'exam-postman',redirect_uri:'https://oauth.pstmn.io/v1/callback',code:result.searchParams.get('code'),code_verifier:verifier})});
   const tokens=await response.json();
   assert.equal(response.status,200);
   const profile=await fetch('http://localhost:8080/api/v1/me',{headers:{Authorization:'Bearer '+tokens.access_token}});
   const claims=JSON.parse(Buffer.from(tokens.access_token.split('.')[1],'base64url'));
   console.log(JSON.stringify({account:account.username,accepted:true,tokenStatus:response.status,profileStatus:profile.status,methods:claims.amr}));
   // End this diagnostic session; leave the user's existing browser sessions alone.
   await fetch('http://localhost:8081/realms/exams/protocol/openid-connect/logout',{method:'POST',body:new URLSearchParams({client_id:'exam-postman',refresh_token:tokens.refresh_token})});
  }
  await context.close();
 }
}finally{await browser.close();}
