const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const { Server } = require('socket.io');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET','POST'] } });

let QUIZ_SETS = {};
try {
  const fileContent = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'questions.json'), 'utf8'));
  QUIZ_SETS = fileContent;
} catch(e) { console.warn('Could not parse questions.json', e); }

const PORT = process.env.PORT || 3000;
const rooms = {};

// --- Gameplay Constants ---
const BASE_POINTS = 100;
const POINTS_PER_SECOND = 10;
const STREAK_BONUS_THRESHOLD = 3;
const STREAK_BONUS_MULTIPLIER = 1.5;
const POST_QUESTION_DELAY_MS = 3000; // 3-second pause between questions

function makeCode(len=4){
  const letters = "ABCDEFGHJKMNPQRSTUVWXYZ";
  let s=''; for(let i=0;i<len;i++) s+=letters.charAt(Math.floor(Math.random()*letters.length));
  return s;
}

function createRoom(quizName){
  let code;
  do { code = makeCode(4); } while(rooms[code]);
  rooms[code] = {
    hostId: null, players: {}, quizName: quizName, currentQuestionIndex: -1,
    questionStartTime: null, roundActive: false, answers: {}, gameTimer: null,
    autoQuestionTimer: 7 // Default to a faster time
  };
  return code;
}

function evaluateAnswers(roomCode){
  const room = rooms[roomCode];
  if(!room) return;
  const q = (QUIZ_SETS[room.quizName] || [])[room.currentQuestionIndex];
  if(!q) return;
  const correct = Number(q.correct);

  for(const sid in room.players){
    const p = room.players[sid];
    if(!p) continue;
    const ans = Number(room.answers[sid]);
    const got = (ans === correct);
    
    if(got){
      const timeTaken = (Date.now() - room.questionStartTime) / 1000;
      const timeRemaining = Math.max(0, room.autoQuestionTimer - timeTaken);
      let pointsAwarded = Math.round(BASE_POINTS + (timeRemaining * POINTS_PER_SECOND));
      p.streak = (p.streak || 0) + 1;
      if (p.streak >= STREAK_BONUS_THRESHOLD) {
          pointsAwarded = Math.round(pointsAwarded * STREAK_BONUS_MULTIPLIER);
      }
      p.score = (p.score || 0) + pointsAwarded;
    } else {
       p.streak = 0;
    }
  }
  room.answers = {};
}

function advanceRound(code) {
    const room = rooms[code];
    if (!room || !room.roundActive) return;
    evaluateAnswers(code);
    const sortedPlayers = Object.values(room.players).sort((a,b) => b.score - a.score);
    io.to(code).emit('scoresUpdated', { players: sortedPlayers });
    const questions = QUIZ_SETS[room.quizName];
    if (room.currentQuestionIndex >= questions.length - 1) {
        room.roundActive = false;
        clearTimeout(room.gameTimer);
        io.to(code).emit('roundEnded', { players: sortedPlayers });
        io.to(code).emit('state', room);
        return;
    }
    room.gameTimer = setTimeout(() => {
        room.currentQuestionIndex++;
        const question = questions[room.currentQuestionIndex];
        question.totalQuestions = questions.length;
        io.to(code).emit('questionChanged', { idx: room.currentQuestionIndex, question: question, timer: room.autoQuestionTimer });
        room.questionStartTime = Date.now();
        io.to(code).emit('state', room);
        scheduleNextAdvance(code);
    }, POST_QUESTION_DELAY_MS);
}

function scheduleNextAdvance(code) {
    const room = rooms[code];
    if (!room) return;
    clearTimeout(room.gameTimer);
    room.gameTimer = setTimeout(() => advanceRound(code), room.autoQuestionTimer * 1000 + 500); // Add 500ms buffer
}

io.on('connection', socket => {
  socket.on('createRoom', ({ quizName, timer }) => {
    const code = createRoom(quizName);
    rooms[code].hostId = socket.id;
    if (timer && Number(timer) > 0) rooms[code].autoQuestionTimer = Number(timer);
    socket.join(code);
    socket.emit('roomCreated', { code, totalQuestions: QUIZ_SETS[quizName].length });
  });

  socket.on('projectorJoin', ({code}) => {
    if(!code || !rooms[code]) return;
    socket.join(code);
    socket.emit('state', rooms[code]);
  });
  
  socket.on('playerJoin', ({code, name, avatar})=>{
    if(!code || !rooms[code]) return socket.emit('joinRejected', { message: 'Room not found.' });
    if(rooms[code].roundActive) return socket.emit('joinRejected', { message: 'Quiz is in progress.' });
    socket.join(code);
    rooms[code].players[socket.id] = { id: socket.id, name: String(name||'Player').slice(0,40), avatar: avatar||'👤', score:0, streak: 0 };
    io.to(code).emit('state', rooms[code]);
    socket.emit('joinedAck', { id: socket.id, code });
  });

  socket.on('startQuiz', ({code})=>{
    if(!code || !rooms[code] || rooms[code].hostId !== socket.id || rooms[code].roundActive) return;
    const room = rooms[code];
    room.roundActive = true;
    room.currentQuestionIndex = 0;
    const questions = QUIZ_SETS[room.quizName];
    const question = questions[room.currentQuestionIndex];
    question.totalQuestions = questions.length;
    io.to(code).emit('roundStarted', { idx: room.currentQuestionIndex, question: question, timer: room.autoQuestionTimer });
    room.questionStartTime = Date.now();
    io.to(code).emit('state', room);
    scheduleNextAdvance(code);
  });

  socket.on('submitAnswer', ({code, answer})=>{
    const room = rooms[code];
    if(!room || !room.roundActive || room.answers[socket.id] !== undefined) return;
    room.answers[socket.id] = answer;
  });

  socket.on('kickPlayer', ({ code, playerId }) => {
    if(!code || !rooms[code] || rooms[code].hostId !== socket.id) return;
    const playerSocket = io.sockets.sockets.get(playerId);
    if (playerSocket) {
        playerSocket.leave(code);
        playerSocket.disconnect(true);
    }
    delete rooms[code].players[playerId];
    io.to(code).emit('state', rooms[code]);
  });

  socket.on('disconnect', ()=>{
    for(const code in rooms){
      if(rooms[code].players?.[socket.id]){
        delete rooms[code].players[socket.id];
        io.to(code).emit('state', rooms[code]);
      }
    }
  });
});

app.get('/api/quizzes', (req, res) => res.json(Object.keys(QUIZ_SETS)));
server.listen(PORT, ()=> console.log('🚀 Server listening on port', PORT));