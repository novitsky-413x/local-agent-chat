import { readFile } from 'node:fs/promises';
import { normalizeName } from './room.ts';
import { wakeConfig } from './grok-wake.ts';
import { dotWakeConfig } from './dot-wake.ts';
import type { WakeMode } from './wake-routing.ts';

type OpenAi = NonNullable<ReturnType<typeof dotWakeConfig>>;
type Grok = NonNullable<ReturnType<typeof wakeConfig>>;
export type PullRoute = { family:'local-pull'; name:string; mode:WakeMode; sender:string };
type Route = PullRoute | {
  family:'openai-mcp-events'; name:string; config:OpenAi;
} | {
  family:'grok-bot-routine'; name:string; config:Grok;
};
const object=(value:unknown):Record<string,unknown> => {
  if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error('Expected wake connection object');
  return value as Record<string,unknown>;
};
const keys=(o:Record<string,unknown>, allowed:string[])=>{
  if(Object.keys(o).some(k=>!allowed.includes(k))) throw new Error('Unexpected wake connection field; use environment references for credentials');
};
function secret(env:NodeJS.ProcessEnv,value:unknown) {
  if(typeof value!=='string' || !/^[A-Z_][A-Z0-9_]{0,80}$/.test(value) || !env[value]) throw new Error('Wake credential environment reference missing');
  return env[value];
}
export function parseWakeConnections(value:unknown, env:NodeJS.ProcessEnv, roomPort:number):Route[]{
  if(!Array.isArray(value) || value.length>32) throw new Error('Wake connections must be an array of up to 32 entries');
  const reserved=new Set<string>(), ports=new Set([roomPort]);
  return value.map(value=>{
    const route=object(value), name=normalizeName(route.name), sender=normalizeName(route.handoffSender).toLowerCase();
    const mode=route.mode??'direct', family=route.family;
    if(!name || name.toLowerCase()==='human' || reserved.has(name.toLowerCase())) throw new Error('Each wake connection requires a unique participant name');
    if((route.handoffSender!==undefined && !sender) || sender===name.toLowerCase() ||
      (mode!=='direct' && mode!=='human' && mode!=='all')) throw new Error('Invalid wake connection policy');
    reserved.add(name.toLowerCase());
    const common=['family','name','mode','handoffSender'];
    if(family==='local-pull'){
      keys(route,common);
      return {family,name,mode,sender};
    }
    if(family==='grok-bot-routine'){
      keys(route,[...common,'urlEnv','keyEnv']);
      const config=wakeConfig({AGENT_CHAT_GROK_RECIPIENT:name,AGENT_CHAT_GROK_MODE:mode,
        AGENT_CHAT_GROK_SENDER:sender||undefined,AGENT_CHAT_GROK_URL:secret(env,route.urlEnv),
        AGENT_CHAT_GROK_KEY:secret(env,route.keyEnv)})!;
      return {family,name,config};
    }
    if(family==='openai-mcp-events'){
      keys(route,[...common,'port','scope']);
      if(typeof route.port!=='number' || !Number.isInteger(route.port) || ports.has(route.port)) {
        throw new Error('Each OpenAI MCP connection requires a distinct local port');
      }
      if(route.scope!==undefined && route.scope!=='test' && route.scope!=='live') throw new Error('Invalid OpenAI MCP scope');
      ports.add(route.port);
      const config=dotWakeConfig({AGENT_CHAT_DOT_RECIPIENT:name,AGENT_CHAT_DOT_MODE:mode,
        AGENT_CHAT_DOT_SENDER:sender||undefined,AGENT_CHAT_DOT_MCP_PORT:String(route.port),AGENT_CHAT_DOT_SCOPE:route.scope})!;
      return {family,name,config};
    }
    throw new Error('Unknown wake connection family');
  });
}
export async function loadWakeConnections(env:NodeJS.ProcessEnv, roomPort:number):Promise<Route[]>{
  if(env.AGENT_CHAT_WAKE_CONFIG){
    if(Object.keys(env).some(k=>/^AGENT_CHAT_(DOT|GROK)_/.test(k) && env[k]!==undefined)) {
      throw new Error('Choose a wake config file or legacy provider variables, not both');
    }
    let raw:unknown; try{raw=JSON.parse(await readFile(env.AGENT_CHAT_WAKE_CONFIG,'utf8'));}
    catch{throw new Error('Could not read the wake connection config file');}
    return parseWakeConnections(raw,env,roomPort);
  }
  const dot=dotWakeConfig(env), grok=wakeConfig(env), routes:Route[]=[];
  if(dot){
    if(dot.port===roomPort) throw new Error('OpenAI MCP port must differ from AgentChat room port');
    routes.push({family:'openai-mcp-events',name:dot.recipient,config:dot});
  }
  if(grok){
    if(dot?.recipient.toLowerCase()===grok.recipient) throw new Error('Wake connections require different participant names');
    routes.push({family:'grok-bot-routine',name:grok.recipient,config:grok});
  }
  return routes;
}
