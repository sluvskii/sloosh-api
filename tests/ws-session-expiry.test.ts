import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { after, describe, it } from "node:test"
import { decodeJwt } from "jose"
import { WebSocket } from "ws"
import { closeIdentityProvider, startIdentityProvider, tokenFor } from "./helpers/identity"
import type { WsHubOptions } from "../src/ws/hub"

await startIdentityProvider()
const { verifyFirebaseIdToken } = await import("../src/middleware/security")
const { SlooshWebSocketHub } = await import("../src/ws/hub")
after(async () => await closeIdentityProvider())

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const deadline = (token: string) => (decodeJwt(token).exp as number) * 1000
async function afterExpiry(token: string) { await sleep(Math.max(0, deadline(token)-Date.now()+80)) }

async function server(options: WsHubOptions = {}) {
  const hub = new SlooshWebSocketHub({ offlineGraceMs: 0, heartbeatIntervalMs: 0, ...options })
  const srv = createServer((_req,res)=>{res.statusCode=404;res.end()})
  srv.on("upgrade",(req,socket,head)=>void hub.handleUpgrade(req,socket,head))
  await new Promise<void>(resolve=>srv.listen(0,"127.0.0.1",resolve))
  const url=`ws://127.0.0.1:${(srv.address() as AddressInfo).port}/ws`
  return {hub,url,close:async()=>{await hub.close();await new Promise<void>(resolve=>srv.close(()=>resolve()))}}
}

class Client {
  readonly frames: any[] = []
  readonly ws: WebSocket
  readonly closed: Promise<number>
  private stopped = false
  constructor(url:string, token:string) {
    this.ws=new WebSocket(url,{headers:{Authorization:`Bearer ${token}`}})
    this.ws.on("message",raw=>this.frames.push(JSON.parse(raw.toString())))
    this.ws.on("error",()=>{})
    this.closed=new Promise<number>(resolve=>this.ws.once("close",code=>{this.stopped=true;resolve(code)}))
  }
  async frame(predicate:(message:any)=>boolean, timeout=2500){
    const until=Date.now()+timeout
    while(Date.now()<until){const i=this.frames.findIndex(predicate);if(i>=0)return this.frames.splice(i,1)[0];if(this.stopped)throw new Error("Socket closed before expected frame");await sleep(5)}
    throw new Error("Timed out waiting for expected frame")
  }
  send(body:Record<string,unknown>){this.ws.send(JSON.stringify(body))}
  async closeWithin(ms:number){let t:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([this.closed,new Promise<never>((_,reject)=>{t=setTimeout(()=>reject(new Error("No expiry close before deadline")),ms)})])}finally{if(t)clearTimeout(t)}}
}

async function hello(url:string,token:string){const c=new Client(url,token);await c.frame(m=>m.type==="hello");return c}

async function upgradeStatus(url:string,token:string):Promise<number>{
  const ws=new WebSocket(url,{headers:{Authorization:`Bearer ${token}`}})
  return new Promise<number>((resolve,reject)=>{
    const timer=setTimeout(()=>{ws.terminate();reject(new Error("Upgrade hung"))},2500)
    ws.on("error",()=>{})
    ws.on("unexpected-response",(_req,res)=>{clearTimeout(timer);const status=res.statusCode??0;res.resume();resolve(status);ws.terminate()})
    ws.on("open",()=>{clearTimeout(timer);ws.close();resolve(101)})
  })
}

describe("websocket credential lease",()=>{
  it("rejects validly signed tokens missing expiration in HTTP verification and WS upgrade",async()=>{
    const token=await tokenFor("fixture-no-exp",{omitExpiration:true})
    assert.equal((await verifyFirebaseIdToken(token,{checkBan:false})).ok,false)
    const s=await server()
    try{assert.equal(await upgradeStatus(s.url,token),401)}finally{await s.close()}
  })
  it("closes an expired socket even without heartbeat and removes it from authenticated presence",async()=>{
    const s=await server()
    try{
      const token=await tokenFor("fixture-short-session",{expiresIn:"3s"})
      const c=await hello(s.url,token)
      c.send({type:"ping",clientTsMs:123});await c.frame(m=>m.type==="pong"&&m.clientTsMs===123)
      assert.equal(s.hub.stats().connectedSockets,1)
      assert.equal(await c.closeWithin(5000),4002)
      assert.ok(Date.now()>=deadline(token))
      assert.equal(s.hub.stats().connectedSockets,0)
      assert.equal(s.hub.stats().onlineUsers,0)
    }finally{await s.close()}
  })
  it("extends only a verified same-UID lease, ignores stale tokens and reconnects with a fresh one",async()=>{
    const s=await server()
    try{
      const original=await tokenFor("fixture-refresh",{expiresIn:"3s"}),fresh=await tokenFor("fixture-refresh",{expiresIn:"6s"})
      const wrong=await tokenFor("fixture-wrong-uid",{expiresIn:"1h"}),c=await hello(s.url,original)
      c.send({type:"auth:refresh",token:wrong});await c.frame(m=>m.type==="error"&&m.code==="forbidden_auth")
      c.send({type:"auth:refresh",token:fresh});await c.frame(m=>m.type==="auth:refreshed")
      c.send({type:"auth:refresh",token:original}) // stale valid token cannot shorten the new lease
      await afterExpiry(original)
      c.send({type:"ping",clientTsMs:456});await c.frame(m=>m.type==="pong"&&m.clientTsMs===456)
      assert.equal(await c.closeWithin(5000),4002)
      assert.ok(Date.now()>=deadline(fresh))
      const reconnect=await hello(s.url,await tokenFor("fixture-refresh"))
      reconnect.send({type:"ping",clientTsMs:789});await reconnect.frame(m=>m.type==="pong"&&m.clientTsMs===789)
      reconnect.ws.close()
    }finally{await s.close()}
  })
  it("a slow refresh cannot supersede a newer verified lease",async()=>{
    const uid="fixture-racing",first=await tokenFor(uid,{expiresIn:"3s"}),older=await tokenFor(uid,{expiresIn:"4s"}),newer=await tokenFor(uid,{expiresIn:"7s"})
    let release!:()=>void; const wait=new Promise<void>(resolve=>release=resolve)
    const s=await server({verifyToken:async(t,opts)=>{if(t===older)await wait;return verifyFirebaseIdToken(t,opts)}})
    try{
      const c=await hello(s.url,first)
      c.send({type:"auth:refresh",token:older});c.send({type:"auth:refresh",token:newer})
      await c.frame(m=>m.type==="auth:refreshed")
      release();await afterExpiry(older)
      c.send({type:"ping",clientTsMs:234});await c.frame(m=>m.type==="pong"&&m.clientTsMs===234)
      assert.equal(await c.closeWithin(5000),4002)
      assert.ok(Date.now()>=deadline(newer))
    }finally{release();await s.close()}
  })
  it("does not relay a post after its sender expires while async channel authorization is pending",async()=>{
    let verifyStarted!:()=>void; const started=new Promise<void>(resolve=>verifyStarted=resolve)
    let release!:()=>void; const wait=new Promise<void>(resolve=>release=resolve)
    const s=await server({verifyChannelOwner:async()=>{verifyStarted();await wait;return true}})
    try{
      const reader=await hello(s.url,await tokenFor("fixture-reader"))
      reader.send({type:"channel:subscribe",channelIds:["fixture_channel"]})
      // A command following subscribe on the same socket proves the subscription has been applied.
      reader.send({type:"ping",clientTsMs:111});await reader.frame(m=>m.type==="pong"&&m.clientTsMs===111)
      const writerToken=await tokenFor("fixture-writer",{expiresIn:"3s"}), writer=await hello(s.url,writerToken)
      writer.send({type:"channel:event",channelId:"fixture_channel",postId:"fixture_post",action:"post",post:{text:"fixture"}})
      await started
      assert.equal(await writer.closeWithin(5000),4002)
      release();await sleep(80)
      assert.equal(reader.frames.some(m=>m.type==="channel:event"&&m.postId==="fixture_post"),false)
      // Fresh sender with same channel authorization should still relay normally.
      const freshWriter=await hello(s.url,await tokenFor("fixture-writer"))
      freshWriter.send({type:"channel:event",channelId:"fixture_channel",postId:"fixture_fresh",action:"post",post:{text:"fixture"}})
      await reader.frame(m=>m.type==="channel:event"&&m.postId==="fixture_fresh")
      reader.ws.close();freshWriter.ws.close()
    }finally{release();await s.close()}
  })
})
