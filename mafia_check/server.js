const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const path = require('path');
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true } });
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.json({ ok: true, service: 'MAFIA NIGHT' }));
const rooms = new Map();
const BASE = {
  basic: [
    { id:'mafia', name:'마피아', team:'mafia', count:1, action:'kill', desc:'밤마다 한 명을 제거합니다.' },
    { id:'citizen', name:'시민', team:'citizen', count:3, action:'none', desc:'토론과 투표로 마피아를 찾아냅니다.' }
  ],
  classic: [
    { id:'mafia', name:'마피아', team:'mafia', count:1, action:'kill', desc:'밤마다 한 명을 제거합니다.' },
    { id:'police', name:'경찰', team:'citizen', count:1, action:'investigate', desc:'밤마다 한 명이 마피아인지 조사합니다.' },
    { id:'doctor', name:'의사', team:'citizen', count:1, action:'heal', desc:'밤마다 한 명을 마피아의 공격에서 보호합니다.' },
    { id:'citizen', name:'시민', team:'citizen', count:3, action:'none', desc:'토론과 투표로 마피아를 찾아냅니다.' }
  ]
};
const code = () => crypto.randomBytes(3).toString('hex').toUpperCase();
const safe = p => ({ id:p.id, name:p.name, alive:p.alive, isHost:p.isHost, connected:p.connected });
const MAX_ROLE_COUNT = 10000;
function pub(room) {
  return { code:room.code, name:room.name, mode:room.mode, phase:room.phase, day:room.day,
    players:[...room.players.values()].map(p=>({...safe(p), ...(room.phase==='ended'?{roleName:p.role?.name||'미배정'}:{})})), roles:room.roles.map(r=>({id:r.id,name:r.name,team:r.team,count:r.count,action:r.action,desc:r.desc})),
    proposals:room.proposals, settings:room.settings, hostId:room.hostId,
    deadline:room.deadline, winner:room.winner, log:room.log.slice(-12) };
}
function emitRoom(room) { io.to(room.code).emit('state', pub(room)); }
function log(room, message) { room.log.push({message, at:Date.now()}); if(room.log.length>80) room.log.shift(); }
function tell(p, event, data) { io.to(p.id).emit(event, data); }
function hostOnly(socket, room) { if(room.hostId!==socket.id){socket.emit('errorMessage','방장만 실행할 수 있습니다.');return false;} return true; }
function alive(room) { return [...room.players.values()].filter(p=>p.alive); }
function clearTimer(room) { if(room.timer) clearTimeout(room.timer); room.timer=null; }
function winCheck(room) {
  const living=alive(room), mafia=living.filter(p=>p.role?.team==='mafia').length, others=living.length-mafia;
  if(mafia===0){room.winner='citizen';room.phase='ended';clearTimer(room);log(room,'시민 팀 승리! 모든 마피아를 찾아냈습니다.');emitRoom(room);return true;}
  if(mafia>=others){room.winner='mafia';room.phase='ended';clearTimer(room);log(room,'마피아 팀 승리! 마피아가 시민 수 이상이 되었습니다.');emitRoom(room);return true;}
  return false;
}
function schedule(room, seconds, callback) { clearTimer(room); room.deadline=Date.now()+seconds*1000; room.timer=setTimeout(callback,seconds*1000); }
function beginNight(room) {
  room.phase='night'; room.nightActions={}; room.votes={};
  log(room,`제 ${room.day}일 밤이 되었습니다. 능력을 사용할 직업은 대상을 선택하세요.`);
  emitRoom(room);
  schedule(room,room.settings.nightSeconds,()=>resolveNight(room));
}
function resolveNight(room) {
  if(room.phase!=='night')return;
  const acts=room.nightActions, living=alive(room);
  const mafiaTargets=Object.entries(acts).filter(([pid,a])=>a.action==='kill' && room.players.get(pid)?.alive && room.players.get(pid)?.role?.team==='mafia' && room.players.get(a.target)?.alive && room.players.get(a.target)?.role?.team!=='mafia').map(([,a])=>a.target);
  let victim=null;
  if(mafiaTargets.length){const counts={};mafiaTargets.forEach(id=>counts[id]=(counts[id]||0)+1);const ranked=Object.entries(counts).sort((a,b)=>b[1]-a[1]);if(ranked.length===1||ranked[0][1]>ranked[1][1])victim=ranked[0][0];else log(room,'마피아의 공격 대상이 동률이어서 아무도 공격받지 않았습니다.');}
  const saved=new Set(Object.values(acts).filter(a=>a.action==='heal').map(a=>a.target));
  if(victim&&!saved.has(victim)){const p=room.players.get(victim);if(p&&p.alive){p.alive=false;log(room,`${p.name}님이 밤 사이 탈락했습니다.`);}}
  else if(victim) log(room,'의사의 치료로 오늘 밤 공격은 막혔습니다.');
  for(const [pid,a] of Object.entries(acts)) if(a.action==='investigate'){
    const target=room.players.get(a.target), investigator=room.players.get(pid);
    if(target&&target.alive&&investigator?.alive&&investigator.role?.action==='investigate') tell(investigator,'privateInfo',{title:'조사 결과',message:`${target.name}님은 ${target.role?.team==='mafia'?'마피아':'마피아가 아닙니다'}.`});
  }
  if(winCheck(room))return;
  room.day++; room.phase='day'; room.votes={}; log(room,`제 ${room.day}일 낮입니다. 토론 후 투표하세요.`); emitRoom(room);
  schedule(room,room.settings.talkMinutes*60,()=>resolveVote(room));
}
function resolveVote(room) {
  if(room.phase!=='day')return;
  const counts={}; Object.values(room.votes).forEach(id=>counts[id]=(counts[id]||0)+1);
  const ranked=Object.entries(counts).sort((a,b)=>b[1]-a[1]);
  if(ranked.length && (ranked.length===1 || ranked[0][1]>ranked[1][1])){
    const target=room.players.get(ranked[0][0]); if(target&&target.alive){target.alive=false;log(room,`${target.name}님이 투표로 탈락했습니다.`);}
  } else log(room,'투표 결과 동률이거나 투표가 없어 아무도 탈락하지 않았습니다.');
  if(winCheck(room))return;
  beginNight(room);
}
function roleFor(room, roleId) { return room.roles.find(r=>r.id===roleId); }
function startGame(room) {
  const ps=[...room.players.values()];
  if(ps.length<4)return {error:'게임을 시작하려면 최소 4명이 필요합니다.'};
  // 기본/일반 모드에서는 시민 수를 참가 인원에 맞춰 자동 조정합니다.
  if(room.mode!=='custom') {
    const citizen=room.roles.find(r=>r.id==='citizen');
    const fixed=room.roles.filter(r=>r!==citizen).reduce((sum,r)=>sum+Math.max(0,Number(r.count)||0),0);
    if(citizen){if(fixed>=ps.length)return {error:'참가 인원보다 마피아·특수 직업 수가 많습니다.'};citizen.count=ps.length-fixed;}
  }
  const bag=[];
  room.roles.forEach(r=>{for(let i=0;i<Math.max(0,Math.min(MAX_ROLE_COUNT,Number(r.count)||0));i++)bag.push(r);});
  if(bag.length!==ps.length)return {error:`직업 수(${bag.length})와 참가자 수(${ps.length})가 다릅니다. 커스텀 모드의 직업 인원수를 조정하세요.`};
  for(let i=bag.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[bag[i],bag[j]]=[bag[j],bag[i]];}
  ps.forEach((p,i)=>{p.role={...bag[i]};p.alive=true;p.hasActed=false;tell(p,'privateRole',{name:p.role.name,team:p.role.team,desc:p.role.desc,action:p.role.action});});
  const mafiaNames=ps.filter(p=>p.role.team==='mafia').map(p=>p.name);ps.filter(p=>p.role.team==='mafia').forEach(p=>tell(p,'privateInfo',{title:'마피아 팀',message:`같은 팀: ${mafiaNames.filter(n=>n!==p.name).join(', ')||'현재 마피아는 당신뿐입니다.'}`}));
  room.phase='day'; room.day=1; room.winner=null; room.votes={}; room.nightActions={}; log(room,'게임이 시작되었습니다. 각자의 직업은 본인에게만 표시됩니다.'); emitRoom(room);
  schedule(room,room.settings.talkMinutes*60,()=>resolveVote(room));
  return {ok:true};
}
io.on('connection', socket=>{
  socket.on('createRoom',({name,playerName})=>{
    name=String(name||'마피아 방').trim().slice(0,24);playerName=String(playerName||'').trim().slice(0,12);
    if(!playerName)return socket.emit('errorMessage','닉네임을 입력하세요.');
    let c=code();while(rooms.has(c))c=code();
    const room={code:c,name,hostId:socket.id,players:new Map(),mode:'basic',roles:BASE.basic.map(r=>({...r})),proposals:[],phase:'lobby',day:0,votes:{},nightActions:{},settings:{talkMinutes:5,nightSeconds:30},log:[],timer:null,deadline:null,winner:null};
    room.players.set(socket.id,{id:socket.id,name:playerName,isHost:true,alive:true,connected:true});rooms.set(c,room);socket.join(c);log(room,`${playerName}님이 방을 만들었습니다.`);socket.emit('joined',{code:c});emitRoom(room);
  });
  socket.on('joinRoom',({code:c,playerName})=>{
    c=String(c||'').trim().toUpperCase();playerName=String(playerName||'').trim().slice(0,12);const room=rooms.get(c);
    if(!playerName)return socket.emit('errorMessage','닉네임을 입력하세요.');if(!room)return socket.emit('errorMessage','방을 찾을 수 없습니다. 방 코드를 확인하세요.');if(room.phase!=='lobby')return socket.emit('errorMessage','이미 게임이 시작된 방에는 참가할 수 없습니다.');
    if([...room.players.values()].some(p=>p.name===playerName))return socket.emit('errorMessage','이미 사용 중인 닉네임입니다.');
    room.players.set(socket.id,{id:socket.id,name:playerName,isHost:false,alive:true,connected:true});socket.join(c);socket.emit('joined',{code:c});log(room,`${playerName}님이 참가했습니다.`);emitRoom(room);
  });
  socket.on('chat',msg=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room)return;const p=room.players.get(socket.id);if(room.phase==='night')return socket.emit('errorMessage','밤에는 채팅할 수 없습니다.');if(room.phase==='day'&&!p.alive)return socket.emit('errorMessage','탈락한 플레이어는 낮 채팅에 참여할 수 없습니다.');msg=String(msg||'').trim().slice(0,180);if(!msg)return;io.to(room.code).emit('chat',{name:p.name,message:msg,at:Date.now()});});
  socket.on('setMode',mode=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='lobby')return;if(!['basic','classic','custom'].includes(mode))return;room.mode=mode;if(mode!=='custom')room.roles=BASE[mode].map(r=>({...r}));else room.roles=[...BASE.classic.map(r=>({...r}))];log(room,`게임 모드를 ${mode==='basic'?'기본 마피아':mode==='classic'?'일반 마피아':'커스텀'}(으)로 변경했습니다.`);emitRoom(room);});
  socket.on('setSettings',s=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='lobby')return;room.settings.talkMinutes=Math.max(1,Math.min(30,Number(s.talkMinutes)||5));room.settings.nightSeconds=Math.max(10,Math.min(180,Number(s.nightSeconds)||30));emitRoom(room);});
  socket.on('addRole',r=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='lobby')return;const name=String(r.name||'').trim().slice(0,16);if(!name)return socket.emit('errorMessage','직업 이름을 입력하세요.');const action=['none','kill','heal','investigate'].includes(r.action)?r.action:'none';room.roles.push({id:'r_'+crypto.randomBytes(4).toString('hex'),name,team:r.team==='mafia'?'mafia':'citizen',count:Math.max(0,Math.min(MAX_ROLE_COUNT,Number(r.count)||1)),action,desc:String(r.desc||'특별한 능력이 없습니다.').slice(0,80)});emitRoom(room);});
  socket.on('removeRole',id=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='lobby')return;room.roles=room.roles.filter(r=>r.id!==id);emitRoom(room);});
  socket.on('updateRoleCount',({id,count})=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='lobby')return;const role=roleFor(room,id);if(!role)return;role.count=Math.max(0,Math.min(MAX_ROLE_COUNT,Number(count)||0));emitRoom(room);});
  socket.on('proposeRole',r=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||room.phase!=='lobby')return;const p=room.players.get(socket.id);const name=String(r.name||'').trim().slice(0,16);if(!name)return socket.emit('errorMessage','직업 이름을 입력하세요.');room.proposals.push({id:'p_'+crypto.randomBytes(4).toString('hex'),name,desc:String(r.desc||'').slice(0,80),team:r.team==='mafia'?'mafia':'citizen',action:['none','kill','heal','investigate'].includes(r.action)?r.action:'none',count:Math.max(0,Math.min(MAX_ROLE_COUNT,Number(r.count)||1)),by:p.name});log(room,`${p.name}님이 새 직업을 제안했습니다.`);emitRoom(room);});
  socket.on('proposalDecision',({id,approve})=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='lobby')return;const i=room.proposals.findIndex(p=>p.id===id);if(i<0)return;const p=room.proposals.splice(i,1)[0];if(approve)room.roles.push({...p,id:'r_'+crypto.randomBytes(4).toString('hex')});log(room,`직업 제안 '${p.name}'을(를) ${approve?'승인':'거절'}했습니다.`);emitRoom(room);});
  socket.on('startGame',()=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='lobby')return;const result=startGame(room);if(result.error)socket.emit('errorMessage',result.error);});
  socket.on('vote',target=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||room.phase!=='day')return;const p=room.players.get(socket.id),t=room.players.get(target);if(!p?.alive||!t?.alive||p.id===t.id)return;room.votes[socket.id]=target;log(room,`${p.name}님이 투표를 완료했습니다.`);emitRoom(room);});
  socket.on('nightAction',target=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||room.phase!=='night')return;const p=room.players.get(socket.id),t=room.players.get(target);if(!p?.alive||!t?.alive)return;const action=p.role?.action;if(!['kill','heal','investigate'].includes(action))return;if(action==='kill'&&p.role.team!=='mafia')return;if(action==='kill'&&t.role?.team==='mafia')return;room.nightActions[socket.id]={action,target};tell(p,'privateInfo',{title:'선택 완료',message:`${t.name}님을 대상으로 선택했습니다.`});});
  socket.on('nextPhase',()=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room))return;if(room.phase==='day')resolveVote(room);else if(room.phase==='night')resolveNight(room);});
  socket.on('restart',()=>{const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room||!hostOnly(socket,room)||room.phase!=='ended')return;clearTimer(room);room.phase='lobby';room.day=0;room.winner=null;room.votes={};room.nightActions={};room.players.forEach(p=>{p.alive=true;delete p.role;tell(p,'roleCleared',{});});log(room,'새 게임을 준비합니다.');emitRoom(room);});
  socket.on('leaveRoom',()=>leave(socket));
  socket.on('disconnect',()=>leave(socket));
});
function leave(socket){const room=[...rooms.values()].find(r=>r.players.has(socket.id));if(!room)return;const p=room.players.get(socket.id);room.players.delete(socket.id);delete room.votes[socket.id];delete room.nightActions[socket.id];log(room,`${p.name}님이 나갔습니다.`);if(room.players.size===0){clearTimer(room);rooms.delete(room.code);return;}if(room.hostId===socket.id){const next=room.players.values().next().value;room.hostId=next.id;next.isHost=true;log(room,`${next.name}님이 새 방장이 되었습니다.`);}if(['day','night'].includes(room.phase)&&winCheck(room))return;emitRoom(room);}
const PORT=process.env.PORT||3000;server.listen(PORT,'0.0.0.0',()=>console.log(`MAFIA NIGHT running on ${PORT}`));
