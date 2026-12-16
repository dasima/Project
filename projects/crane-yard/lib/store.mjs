import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeSeed } from './seed.mjs';
import { roles, iso, frame, project, check, Rejected } from './model.mjs';
import { context, execute, audit } from './actions.mjs';

const tables=['materials','piles','cranes','tasks','alarms','segments','ledger','logs'];
const maxFrames=120;
const idMap={};
for (const name of tables) idMap[name]=`INSERT INTO ${name}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE body<>excluded.body`;

export class Yard {
  constructor(path=':memory:',clock=()=>Date.now()) {
    this.clock=clock;
    if(path!==':memory:') mkdirSync(dirname(path),{recursive:true});
    this.db=new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS snapshots(seq INTEGER PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)));
    `);
    for(const name of tables) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${name}(id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)) CHECK(id=json_extract(body,'$.id')))`);
    }
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_per_task_pile
      ON ledger(json_extract(body,'$.taskId'),json_extract(body,'$.pileId'))
      WHERE json_extract(body,'$.taskId')<>''`);
    this.queries=Object.fromEntries(tables.map(name=>[name,this.db.prepare(idMap[name])]));
    this.transaction(()=>{
      if(!this.version()){
        const {state,snapshots}=makeSeed(iso(this.clock()));
        this.write(state);
        for(const snap of snapshots) this.snapshot(snap);
      }
    });
  }
  transaction(job,readOnly=false) {
    this.db.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE');
    try {
      const result=job();
      this.db.exec('COMMIT');
      return result;
    } catch(e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  version() {
    return this.db.prepare("SELECT value FROM meta WHERE key='revision'").get()?.value;
  }
  load() {
    const s={revision:this.version()};
    for(const name of tables) s[name]=this.db.prepare(`SELECT body FROM ${name} ORDER BY rowid`).all().map(v=>JSON.parse(v.body));
    return s;
  }
  write(s,before={}) {
    for(const name of tables) {
      const stmt=this.queries[name];
      for(const row of s[name]) {
        const json=JSON.stringify(row);
        if(before[name]?.get(row.id)!==json) stmt.run(row.id,json);
      }
    }
    this.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('revision',?)").run(s.revision);
  }
  snapshot(snap) {
    this.db.prepare('INSERT INTO snapshots(body) VALUES(?)').run(JSON.stringify(snap));
    this.db.prepare('DELETE FROM snapshots WHERE seq<=(SELECT MAX(seq) FROM snapshots)-?').run(maxFrames);
  }
  capture() {
    this.transaction(()=>this.snapshot(frame(this.load(),iso(this.clock()))));
  }
  get(role=roles[0]) {
    check(roles.includes(role),'无效角色',403);
    return this.transaction(()=>{
      const snapshots=this.db.prepare('SELECT body FROM snapshots ORDER BY seq').all().map(v=>JSON.parse(v.body));
      return project(this.load(),iso(this.clock()),role,snapshots);
    },true);
  }
  act(action,role=roles[0]) {
    check(roles.includes(role),'无效角色',403);
    check(action && typeof action==='object' && !Array.isArray(action),'请提交 JSON 对象');
    const now=iso(this.clock()),ctx=context(action,role,now);
    try {
      this.transaction(()=>{
        const s=this.load();
        const before=Object.fromEntries(tables.map(name=>[name,new Map(s[name].map(r=>[r.id,JSON.stringify(r)]))]));
        execute(s,ctx,action);
        if(action.action!=='role') s.revision++;
        s.logs.push(audit(ctx));
        this.write(s,before);
        if(action.action!=='role') this.snapshot(frame(s,now));
      });
    } catch(e) {
      if(e instanceof Rejected) {
        const item=audit(ctx,e.message);
        this.queries.logs.run(item.id,JSON.stringify(item));
      }
      throw e;
    }
    return this.get(ctx.nextRole);
  }
  close() { this.db.close(); }
}
