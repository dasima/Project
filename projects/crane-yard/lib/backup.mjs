import { backup, DatabaseSync } from 'node:sqlite';
import { copyFileSync, constants, existsSync, mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const data=fileURLToPath(new URL('../data/yard.sqlite',import.meta.url));
const backupDir=fileURLToPath(new URL('../backups/',import.meta.url));

function verify(db){
  const checked=db.prepare('PRAGMA integrity_check').all();
  if(checked.length!==1 || checked[0].integrity_check!=='ok') throw Error('SQLite 完整性检查未通过');
  const tables=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(item=>item.name));
  for(const name of ['meta','tasks','cranes','piles','materials','alarms','segments','ledger','logs','snapshots']) {
    if(!tables.has(name)) throw Error('缺少仿真数据表 '+name);
  }
  const revision=db.prepare("SELECT value FROM meta WHERE key='revision'").get()?.value;
  if(!Number.isSafeInteger(revision) || revision<1) throw Error('业务版本无效');
  return revision;
}

// SQLite 在线备份包含 WAL 中已提交的事务。只发布经过校验、无旁路文件依赖的独立副本。
export async function copyYard(source,destination){
  const target=resolve(destination);
  if([target,target+'-wal',target+'-shm',target+'-journal'].some(existsSync)) {
    throw Error('目标已存在或有关联的事务文件，请使用新路径');
  }
  const src=new DatabaseSync(resolve(source),{readOnly:true});
  try {
    verify(src);
    mkdirSync(dirname(target),{recursive:true});
    const temp=mkdtempDisposableSync(resolve(dirname(target),'.yard-copy-'));
    try {
      const stage=resolve(temp.path,'stage.sqlite');
      await backup(src,stage);
      const db=new DatabaseSync(stage);
      let revision;
      try {
        db.exec('PRAGMA journal_mode=DELETE');
        revision=verify(db);
      } finally { db.close(); }
      copyFileSync(stage,target,constants.COPYFILE_EXCL);
      return {target,revision};
    } finally { temp.remove(); }
  } finally { src.close(); }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const [cmd,...args]=process.argv.slice(2);
  try {
    const filename='yard-'+new Date().toISOString().replace(/[:.]/g,'-')+'.sqlite';
    let result;
    if(cmd==='backup' && args.length<=1) result=await copyYard(process.env.YARD_DB || data,args[0]||resolve(backupDir,filename));
    else if(cmd==='restore' && args.length===2) result=await copyYard(args[0],args[1]);
    else throw Error('用法  node lib/backup.mjs backup [新备份路径]  或  node lib/backup.mjs restore <备份路径> <新数据库路径>');
    console.log((cmd==='backup'?'备份':'恢复')+'完成，已通过完整性检查。业务版本 '+result.revision+'，文件 '+result.target);
  } catch(e){
    console.error('操作失败，'+e.message);
    process.exitCode=1;
  }
}
