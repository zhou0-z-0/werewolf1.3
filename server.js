const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server); // Render 默认同源，无需额外 CORS

// 静态与健康
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public/index.html')));
app.get('/health', (_, res) => res.status(200).send('ok'));

// ---------------- 数据结构 ----------------
const rooms = {}; // roomId -> {id, host, players, seats, state, settings}
// 玩家结构：{id, name, seat, role, alive, isHost, team, isPoisoned, connected, meta}

const DEFAULT_ROLES = ['白狼王','狼人','预言家','女巫','猎人','守卫','野孩子'];

const ALL_ROLES = {
  '白狼王': { camp: 'wolf' },
  '狼人': { camp: 'wolf' },
  '预言家': { camp: 'villager' },
  '女巫': { camp: 'villager' },
  '猎人': { camp: 'villager' },
  '守卫': { camp: 'villager' },
  '野孩子': { camp: 'villager' },
  '平民': { camp: 'villager' }
};

function createRoomId(){ return Math.random().toString(36).slice(2,7).toUpperCase(); }
function isWolf(p){ if(!p) return false; if(p.role==='野孩子' && p.meta?.convertedToWolf) return true; return ['白狼王','狼人'].includes(p.role); }

function buildRoom(roomId, hostId){
  return {
    id: roomId,
    host: hostId,
    createdAt: Date.now(),
    players: {},
    seats: new Array(7).fill(null),
    settings: {
      maxPlayers: 7,
      rolesPool: [...DEFAULT_ROLES], // 预留：后期房主可改
      rules: { witchSameNightBoth: true, witchSelfSaveOnlyFirstNight: false }
    },
    state: {
      phase: 'lobby',
      day: 0,
      firstNight: true,
      order: ['night-guard','night-seer','night-wolf','night-witch','night-wildchild'],
      pending: {
        guardTarget: null,
        seerTarget: null,
        wolfTarget: null,
        witchSave: null, // true/false/null
        witchPoisonTarget: null,
        wwKingRevengeTarget: null,
        hunterShotTarget: null,
        votes: {}
      },
      lastNight: {
        killedByWolf: null,
        savedByWitch: false,
        poisonedTargets: []
      },
      history: []
    }
  };
}

function log(room, msg){ room.state.history.push({t:Date.now(), msg}); }
function broadcastRoom(room){
  const pub = {
    roomId: room.id,
    hostId: room.host,
    settings: room.settings,
    state: room.state,
    players: Object.values(room.players).map(p=>({id:p.id,name:p.name,seat:p.seat,alive:p.alive,connected:p.connected,isHost:p.isHost})),
    seats: room.seats.map(sid=> sid? ({seat: room.players[sid].seat, name: room.players[sid].name, alive: room.players[sid].alive}) : null )
  };
  io.to(room.id).emit('room:update', pub);
}
function findBySeat(room, seat){ const sid = room.seats[seat]; return sid? room.players[sid]: null; }
function alive(room){ return Object.values(room.players).filter(p=>p.alive); }
function checkWin(room){
  const A = alive(room);
  const wolves = A.filter(isWolf).length;
  const goods = A.length - wolves;
  if (wolves<=0) return 'villager';
  if (wolves>=goods) return 'wolf';
  return null;
}

function assignRoles(room){
  const enabled = [...room.settings.rolesPool]; // 7 个
  while (enabled.length < room.settings.maxPlayers) enabled.push('平民');
  const roles = enabled.slice(0, room.settings.maxPlayers).sort(()=>Math.random()-0.5);
  room.seats.forEach((sid, i)=>{
    const p = room.players[sid];
    p.role = roles[i];
    p.alive = true;
    p.team = ALL_ROLES[p.role]?.camp === 'wolf' ? 'wolf' : 'villager';
    p.connected = true;
    p.isPoisoned = false;
    p.meta = {
      chosenIdol: null,
      convertedToWolf: false,
      guardedLast: null,
      used: { antidote:false, poison:false, wwk:false }
    };
  });
}

function setPhase(room, phase){ room.state.phase = phase; broadcastRoom(room); }
function notifyTurn(room){
  const phase = room.state.phase;
  Object.values(room.players).forEach(p=>{
    if(!p.alive) return;
    switch(phase){
      case 'night-guard': if(p.role==='守卫') io.to(p.id).emit('turn',{phase}); break;
      case 'night-seer': if(p.role==='预言家') io.to(p.id).emit('turn',{phase}); break;
      case 'night-wolf': if(isWolf(p)) io.to(p.id).emit('turn',{phase}); break;
      case 'night-witch': if(p.role==='女巫') io.to(p.id).emit('turn',{phase}); break;
      case 'night-wildchild': if(room.state.firstNight && p.role==='野孩子' && p.meta.chosenIdol==null) io.to(p.id).emit('turn',{phase}); break;
      case 'dawn': resolveNight(room); break;
      case 'day-discuss': io.to(room.id).emit('turn',{phase}); break;
      case 'day-vote': io.to(room.id).emit('turn',{phase}); break;
      case 'over': io.to(room.id).emit('turn',{phase});
        Object.values(room.players).forEach(pp=> io.to(pp.id).emit('revealRole',{role:pp.role,team:pp.team,seat:pp.seat}) );
        break;
    }
  });
}

function proceedAfterDeaths(room, after){
  const winner = checkWin(room);
  if (winner){ setPhase(room,'over'); io.to(room.id).emit('game:over',{winner}); return; }
  if (after==='night'){
    setPhase(room, 'day-discuss');
    room.state.firstNight=false;
    room.state.pending.guardTarget=null;
    room.state.pending.seerTarget=null;
    room.state.pending.wolfTarget=null;
    room.state.pending.witchSave=null;
    room.state.pending.witchPoisonTarget=null;
  } else if (after==='day-vote'){
    room.state.day += 1;
    setPhase(room,'night-guard');
    notifyTurn(room);
  } else {
    setPhase(room,'day-discuss');
  }
}

function kill(room, p, reason){ if(!p.alive) return; p.alive=false; log(room, `座位${p.seat} 死亡（${reason}）`); }

function resolveDeathsAndAbilities(room, after){
  const deaths = Object.values(room.players).filter(p=> !p.alive && !p.meta.deathResolved);
  if (deaths.length===0) return proceedAfterDeaths(room, after);
  deaths.forEach(p=> p.meta.deathResolved=true);

  // 白狼王
  const wwk = deaths.find(p=> p.role==='白狼王');
  if (wwk && !wwk.meta.used.wwk){
    io.to(wwk.id).emit('ask:wwKingRevenge',{});
    setTimeout(()=>{
      const seat = room.state.pending.wwKingRevengeTarget;
      if (seat!=null){ const t = findBySeat(room, seat); if (t && t.alive){ kill(room,t,'白狼王带走'); } }
      room.state.pending.wwKingRevengeTarget=null; wwk.meta.used.wwk=true;
      resolveDeathsAndAbilities(room, after);
    }, 7000);
    return;
  }
  // 猎人（若被女巫毒死则不能开枪）
  const hunter = deaths.find(p=> p.role==='猎人');
  if (hunter && !hunter.isPoisoned){
    io.to(hunter.id).emit('ask:hunterShoot',{});
    setTimeout(()=>{
      const seat = room.state.pending.hunterShotTarget;
      if (seat!=null){ const t = findBySeat(room, seat); if (t && t.alive){ kill(room,t,'猎人开枪'); } }
      room.state.pending.hunterShotTarget=null;
      resolveDeathsAndAbilities(room, after);
    }, 7000);
    return;
  }
  proceedAfterDeaths(room, after);
}

function recalcWildChild(room){
  // 偶像死 → 转狼
  Object.values(room.players).forEach(p=>{
    if (p.alive && p.role==='野孩子' && p.meta.chosenIdol!=null){
      const idol = findBySeat(room, p.meta.chosenIdol);
      if(!idol || !idol.alive){ p.meta.convertedToWolf=true; p.team='wolf'; log(room, `野孩子座位${p.seat} 偶像死亡 → 转为狼阵营`); }
    }
  });
}

function resolveNight(room){
  const guardSeat = room.state.pending.guardTarget;
  const wolfSeat = room.state.pending.wolfTarget;
  const save = room.state.pending.witchSave===true;
  const poisonSeat = room.state.pending.witchPoisonTarget;

  let died = [];
  if (wolfSeat!=null){
    const v = findBySeat(room, wolfSeat);
    const guarded = guardSeat===wolfSeat;
    if (v && v.alive){
      if (!guarded){ if (!save){ died.push({p:v, reason:'夜杀'}); } }
      else { log(room, `守卫守住座位${wolfSeat}`); }
    }
  }
  if (poisonSeat!=null){ const t = findBySeat(room, poisonSeat); if (t && t.alive){ t.isPoisoned=true; died.push({p:t, reason:'女巫毒'}); } }
  died.forEach(d=> kill(room, d.p, d.reason));

  // 野孩子转阵营检查
  recalcWildChild(room);

  resolveDeathsAndAbilities(room, 'night');
}

function tryAdvanceNight(room){
  const ph = room.state.phase;
  if (ph==='night-guard'){
    if (room.state.pending.guardTarget!=null){ setPhase(room,'night-seer'); notifyTurn(room); }
  } else if (ph==='night-seer'){
    if (room.state.pending.seerTarget!=null){ setPhase(room,'night-wolf'); notifyTurn(room); }
  } else if (ph==='night-wolf'){
    if (room.state.pending.wolfTarget!=null){ setPhase(room,'night-witch'); notifyTurn(room); }
  } else if (ph==='night-witch'){
    if (room.state.pending.witchSave!==null){ // 允许不毒
      if (room.state.firstNight) { setPhase(room, 'night-wildchild'); notifyTurn(room); }
      else { setPhase(room, 'dawn'); notifyTurn(room); }
    }
  } else if (ph==='night-wildchild'){
    const wc = Object.values(room.players).find(p=>p.role==='野孩子');
    if (!room.state.firstNight || (wc && wc.meta.chosenIdol!=null)) { setPhase(room,'dawn'); notifyTurn(room); }
  }
}

// ---------------- Socket 事件 ----------------
io.on('connection', (socket)=>{
  // 创建房间（参考你的事件名）
  socket.on('createRoom', (playerName)=>{
    const roomId = createRoomId();
    rooms[roomId] = buildRoom(roomId, socket.id);
    socket.join(roomId);
    addPlayer(rooms[roomId], socket, playerName, true);
    socket.emit('roomCreated', roomId);
    broadcastRoom(rooms[roomId]);
  });

  // 加入房间
  socket.on('joinRoom', ({roomId, playerName})=>{
    const room = rooms[roomId];
    if (!room) return socket.emit('error','房间不存在');
    if (room.state.phase!=='lobby') return socket.emit('error','游戏已开始，无法加入');
    const free = room.seats.findIndex(s=>!s);
    if (free===-1) return socket.emit('error','房间已满');
    socket.join(roomId);
    addPlayer(room, socket, playerName || `玩家${socket.id.slice(0,4)}`);
    broadcastRoom(room);
  });

  // 聊天（夜晚仅狼队聊天）
  socket.on('chat:send', ({roomId, text})=>{
    const room = rooms[roomId]; if(!room) return;
    const p = room.players[socket.id]; if(!p || !p.alive) return;
    if (room.state.phase.startsWith('night')){
      if (isWolf(p)) {
        Object.values(room.players).forEach(pp=>{ if(isWolf(pp)) io.to(pp.id).emit('chat',{name:p.name,text,night:true}); });
      }
    } else {
      io.to(roomId).emit('chat',{name:p.name,text});
    }
  });

  // 房主开始游戏
  socket.on('startGame', ()=>{
    const player = findPlayerBySocket(socket.id);
    if (!player) return; const room = rooms[player.roomId]; if(!room) return;
    if (room.host!==socket.id) return socket.emit('error','仅房主可开始');
    const count = Object.keys(room.players).length;
    if (count!==room.settings.maxPlayers) return socket.emit('error',`需要 ${room.settings.maxPlayers} 人`);

    assignRoles(room);
    room.state.day=1; room.state.firstNight=true;
    setPhase(room,'night-guard');
    log(room,'游戏开始，夜幕降临');
    notifyTurn(room);
    // 私发身份
    Object.values(room.players).forEach(p=> io.to(p.id).emit('revealRole',{role:p.role,team:p.team,seat:p.seat}) );
  });

  // 守卫
  socket.on('action:guard', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || p.role!=='守卫' || room.state.phase!=='night-guard') return;
    if (p.meta.guardedLast===targetSeat) return socket.emit('error','不能连续守同一人');
    room.state.pending.guardTarget = targetSeat; p.meta.guardedLast=targetSeat; tryAdvanceNight(room);
  });

  // 预言家
  socket.on('action:seer', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || p.role!=='预言家' || room.state.phase!=='night-seer') return;
    room.state.pending.seerTarget = targetSeat; const t = findBySeat(room, targetSeat);
    const isW = !!t && isWolf(t); io.to(p.id).emit('seer:result',{targetSeat,isWolf:isW});
    tryAdvanceNight(room);
  });

  // 狼队刀人
  socket.on('action:wolfKill', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || !isWolf(p) || room.state.phase!=='night-wolf') return;
    room.state.pending.wolfTarget = targetSeat; // 以最后一次为准
    Object.values(room.players).forEach(pp=>{ if(isWolf(pp)) io.to(pp.id).emit('wolf:target',{targetSeat}); });
    tryAdvanceNight(room);
  });

  // 女巫解药
  socket.on('action:witchSave', ({roomId, save})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || p.role!=='女巫' || room.state.phase!=='night-witch') return;
    if (p.meta.used.antidote) return socket.emit('error','解药已用完');
    const wolfTarget = room.state.pending.wolfTarget; if (wolfTarget==null) return socket.emit('error','本夜无狼刀');
    room.state.pending.witchSave = !!save; if (save){ p.meta.used.antidote=true; }
    tryAdvanceNight(room);
  });

  // 女巫毒药
  socket.on('action:witchPoison', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || p.role!=='女巫' || room.state.phase!=='night-witch') return;
    if (p.meta.used.poison) return socket.emit('error','毒药已用完');
    room.state.pending.witchPoisonTarget = targetSeat; p.meta.used.poison=true;
    const t = findBySeat(room, targetSeat); if (t) t.isPoisoned = true;
    tryAdvanceNight(room);
  });

  // 野孩子选偶像（首夜）
  socket.on('action:wildChildSetIdol', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || p.role!=='野孩子' || room.state.phase!=='night-wildchild') return;
    if (p.meta.chosenIdol!=null) return socket.emit('error','已选择过偶像');
    p.meta.chosenIdol = targetSeat; tryAdvanceNight(room);
  });

  // 白天投票
  socket.on('vote:day', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || !p.alive || room.state.phase!=='day-vote') return;
    room.state.pending.votes[p.seat] = targetSeat; io.to(roomId).emit('vote:update', room.state.pending.votes);
  });
  socket.on('vote:count', ({roomId})=>{
    const room = rooms[roomId]; if(!room) return; if (room.host!==socket.id) return;
    if (room.state.phase!=='day-vote') return;
    const tally = {}; Object.values(room.state.pending.votes).forEach(to=>{ tally[to]=(tally[to]||0)+1; });
    let max=-1, seat=null; for (const [k,v] of Object.entries(tally)){ const s=Number(k); if (v>max){max=v; seat=s;} else if (v===max){ seat=null; } }
    if (seat!=null){ const t = findBySeat(room, seat); if (t && t.alive){ kill(room, t, '白天处决'); } }
    else { log(room,'平票无人出局'); }
    resolveDeathsAndAbilities(room, 'day-vote');
  });

  // 技能回合触发
  socket.on('ability:wwKingRevenge', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || p.role!=='白狼王') return; room.state.pending.wwKingRevengeTarget = targetSeat; io.to(p.id).emit('ok','已选择');
  });
  socket.on('ability:hunterShoot', ({roomId, targetSeat})=>{
    const room = rooms[roomId]; if(!room) return; const p = room.players[socket.id];
    if (!p || p.role!=='猎人') return; room.state.pending.hunterShotTarget = targetSeat; io.to(p.id).emit('ok','已选择');
  });

  // 阶段切换（房主触发：从白天讨论到投票）
  socket.on('host:toVote', ({roomId})=>{ const room = rooms[roomId]; if(!room) return; if (room.host!==socket.id) return; room.state.pending.votes={}; setPhase(room,'day-vote'); });

  socket.on('disconnect', ()=>{ markDisconnect(socket.id); });
});

function addPlayer(room, socket, name, isHost=false){
  const seat = room.seats.findIndex(s=>!s);
  if (seat===-1) { io.to(socket.id).emit('error','房间已满'); return; }
  room.players[socket.id] = { id: socket.id, name: name||`玩家${socket.id.slice(0,4)}`, seat, role:null, alive:true, isHost:!!isHost, team:'villager', isPoisoned:false, connected:true, meta:{} };
  room.seats[seat] = socket.id;
  if (isHost) room.host = socket.id;
}

function markDisconnect(sid){
  for (const rid of Object.keys(rooms)){
    const room = rooms[rid];
    if (room.players[sid]){ room.players[sid].connected=false; broadcastRoom(room); }
  }
}

// 公开 API：房主修改神职（为“后期考虑”预留）
app.post('/api/roles', express.json(), (req,res)=>{
  const { roomId, roles } = req.body||{};
  const room = rooms[roomId]; if(!room) return res.status(404).json({ok:false,msg:'room not found'});
  room.settings.rolesPool = Array.isArray(roles)&&roles.length? roles.slice(0,7) : [...DEFAULT_ROLES];
  return res.json({ok:true, roles: room.settings.rolesPool});
});

// ---------------- 启动 ----------------
const PORT = process.env.PORT || 3000;
server.listen(PORT, ()=> console.log('Werewolf 7P listening on', PORT));
