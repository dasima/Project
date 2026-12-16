import {spawn} from 'node:child_process'
import {buildServer} from './server.mjs'

const port=Number(process.env.PORT||18796)
if(!Number.isInteger(port)||port<1||port>65535) throw Error('PORT 必须为 1 至 65535 的整数')
const url='http://127.0.0.1:'+port
function show(){
  console.log('料场数字孪生管理系统（本地仿真） '+url)
  if(process.env.YARD_NO_BROWSER!=='1'&&process.platform==='win32'){
    const child=spawn('cmd.exe',['/d','/c','start','',url],{windowsHide:true,stdio:'ignore'})
    child.on('error',()=>console.log('请在浏览器中打开上述地址。'))
  }
}
async function running(){
  try{
    const response=await fetch(url+'/api/state',{signal:AbortSignal.timeout(1600),redirect:'error'})
    const s=await response.json()
    return response.ok&&s.simulation===true&&s.piles?.length&&s.cranes?.length
  }catch{return false}
}
if(await running()){
  console.log('本机仿真已在运行，沿用现有服务。')
  show()
}else{
  const app=buildServer()
  app.once('error',e=>{console.error('无法启动，请检查端口和数据目录。',e.message);app.close();process.exitCode=1})
  app.listen(port,'127.0.0.1',()=>{show();console.log('保留此窗口，按 Ctrl+C 可以停止服务。')})
  process.on('SIGINT',()=>app.close())
}
