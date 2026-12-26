import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {parseEnv} from 'node:util'
import {createHmac} from 'node:crypto'
import {fail} from './core.ts'

// Keep the provider's secrets outside the browser, the Docker image and child process environments.
const require=createRequire(import.meta.url)
const {default:Client,SendSmsVerifyCodeRequest,CheckSmsVerifyCodeRequest}=
  require('@alicloud/dypnsapi20170525') as typeof import('@alicloud/dypnsapi20170525')
const {$OpenApiUtil}=require('@alicloud/openapi-core') as typeof import('@alicloud/openapi-core')
const {RuntimeOptions}=require('@darabonba/typescript') as typeof import('@darabonba/typescript')
const env=process.env.PUBLIC_DEMO==='1'&&process.env.PNVS_CONFIG_FILE
  ?parseEnv(readFileSync(process.env.PNVS_CONFIG_FILE,'utf8')):{}
const {PNVS_ACCESS_KEY_ID:accessKeyId,PNVS_ACCESS_KEY_SECRET:accessKeySecret,
  PNVS_SIGN_NAME:signName,PNVS_TEMPLATE_CODE:templateCode,PNVS_PHONE_KEY:phoneKey}=env
const schemeName=env.PNVS_SCHEME_NAME||'zhenyue-demo'
export const smsReady=Boolean(accessKeyId&&accessKeySecret&&signName&&templateCode&&
  /^[a-f0-9]{64}$/i.test(phoneKey??'')&&schemeName.length<=20)
const client=smsReady?new Client(new $OpenApiUtil.Config({accessKeyId,accessKeySecret,endpoint:'dypnsapi.aliyuncs.com'})):null
const runtime=()=>new RuntimeOptions({connectTimeout:5000,readTimeout:5000,autoretry:false,maxAttempts:1})

export function phoneIdentifier(phone:string){
  if(!smsReady)fail(503,'尚未配置演示站短信认证')
  return createHmac('sha256',Buffer.from(phoneKey!,'hex')).update('demo-phone:'+phone).digest('hex')
}

function unavailable(action:string,problem:unknown):never{
  // SDK errors can contain the full request. Never print a message, request body or exception stack.
  const code=(problem as {code?:unknown}|null)?.code
  const reason=typeof code==='string'&&/^[A-Za-z][A-Za-z_.-]{0,60}$/.test(code)?code:'PROVIDER_ERROR'
  console.warn('PNVS',action,reason)
  if(/BUSINESS_LIMIT|FREQUENCY|THROTTLING/i.test(reason))fail(429,'短信过于频繁，请稍后再试')
  fail(502,'短信认证服务暂不可用，请稍后再试','DEMO_SMS_PROVIDER')
}

export async function sendVerification(phone:string,outId:string){
  if(!client)fail(503,'尚未配置演示站短信认证')
  const request=new SendSmsVerifyCodeRequest({
    phoneNumber:phone,countryCode:'86',outId,schemeName,signName,templateCode,
    templateParam:JSON.stringify({code:'##code##',min:'5'}),
    codeLength:6,codeType:1,validTime:300,interval:60,duplicatePolicy:1,returnVerifyCode:false,autoRetry:0
  })
  const result=await client.sendSmsVerifyCodeWithOptions(request,runtime()).catch(e=>unavailable('send',e))
  if(result.body?.code!=='OK'||result.body.success!==true)unavailable('send',result.body)
}

export async function checkVerification(phone:string,verifyCode:string,outId:string){
  if(!client)fail(503,'尚未配置演示站短信认证')
  const request=new CheckSmsVerifyCodeRequest({phoneNumber:phone,countryCode:'86',verifyCode,outId,schemeName})
  const result=await client.checkSmsVerifyCodeWithOptions(request,runtime()).catch(e=>unavailable('check',e))
  if(result.body?.code!=='OK'||result.body.success!==true)unavailable('check',result.body)
  return result.body.model?.verifyResult==='PASS'
}
