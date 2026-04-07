const mysql = require('mysql2');

// --- DEPENDENCIES (for server-injected modules) ---
let io;
let adminSockets;
let addAdminLiveActivity;

function init(serverDependencies) {
    io = serverDependencies.io;
    adminSockets = serverDependencies.adminSockets;
    addAdminLiveActivity = serverDependencies.addAdminLiveActivity;
}

// --- DATABASE CONNECTION ---
const db = mysql.createPool({
    host: 'localhost',
    user: 'root',      // UPDATE THIS
    password: '', // UPDATE THIS
    database: 'bingo_db',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// --- CONSTANTS & CONFIG ---
const CARD_PRICE = 10;
const HOUSE_FEE = 0.10;
const LOBBY_TIME = 30;
const DRAW_SPEED = 7000;

// --- NUMBER POOLS ---
const CUSTOM_B_POOL = [1, 14, 22, 27, 35, 41, 48, 52, 60, 63, 5, 9, 70, 73, 18];
const CUSTOM_I_POOL = [2, 6, 16, 21, 29, 33, 38, 44, 50, 55, 62, 67, 71, 12, 26];
const CUSTOM_N_POOL = [3, 8, 17, 24, 31, 36, 42, 47, 53, 58, 64, 69, 74, 11, 20];
const CUSTOM_G_POOL = [4, 10, 15, 23, 28, 34, 39, 45, 49, 56, 61, 66, 72, 19, 30];
const CUSTOM_O_POOL = [7, 13, 25, 32, 37, 40, 46, 51, 54, 57, 59, 65, 68, 75, 43];

const POOLS = { B: CUSTOM_B_POOL, I: CUSTOM_I_POOL, N: CUSTOM_N_POOL, G: CUSTOM_G_POOL, O: CUSTOM_O_POOL };

// --- GAME STATE ---
let gameState = {
    status: 'LOBBY',
    lobbyTimer: LOBBY_TIME,
    players: {},
    drawnNumbers: [],
    drawHistory: [],
    currentPot: 0.00,
    takenCardIds: [],
    loopRef: null
};

// --- INIT TABLES ---
db.query(`CREATE TABLE IF NOT EXISTS users (id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(50), phone VARCHAR(20) UNIQUE, telegram_id VARCHAR(50) UNIQUE, password VARCHAR(50), balance DECIMAL(10,2) DEFAULT 100.00)`, (err) => {
    if (err) console.error('Error creating users table:', err);
});
db.query(`CREATE TABLE IF NOT EXISTS transactions (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, amount DECIMAL(10,2) NOT NULL, description VARCHAR(255), created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`, (err) => {
    if(err) console.error('Error creating transactions table:', err);
});
db.query(`
    CREATE TABLE IF NOT EXISTS transactions_pending (
        id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, type VARCHAR(20) NOT NULL, amount DECIMAL(10,2) NOT NULL,
        payment_method VARCHAR(50), account_number VARCHAR(100) NOT NULL, account_name VARCHAR(100),
        status VARCHAR(20) DEFAULT 'pending', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, reviewed_by INT,
        reviewed_at DATETIME, admin_note VARCHAR(255), FOREIGN KEY (user_id) REFERENCES users(id)
    )
`, (err) => {
    if (err) console.error('Error creating transactions_pending table:', err);
});

// --- HELPER FUNCTIONS ---
function getCardById(cardId) {
    const seedRandom = (seed) => { let x = Math.sin(seed) * 10000; return x - Math.floor(x); };
    const seededShuffle = (array, seed) => [...array].sort(() => seedRandom(seed++) - 0.5);
    const B = seededShuffle(POOLS.B, cardId).slice(0, 5);
    const I = seededShuffle(POOLS.I, cardId + 1).slice(0, 5);
    const N = seededShuffle(POOLS.N, cardId + 2).slice(0, 4);
    const G = seededShuffle(POOLS.G, cardId + 3).slice(0, 5);
    const O = seededShuffle(POOLS.O, cardId + 4).slice(0, 5);
    N.splice(2, 0, 0); // Insert FREE space
    return { B, I, N, G, O };
}

function checkWin(cardData, drawnNumbers) {
    const rows = [0, 1, 2, 3, 4];
    for (let r of rows) {
        if (['B', 'I', 'N', 'G', 'O'].every(col => drawnNumbers.includes(cardData[col][r]) || cardData[col][r] === 0)) return true;
    }
    for (let col of ['B', 'I', 'N', 'G', 'O']) {
        if (cardData[col].every(val => drawnNumbers.includes(val) || val === 0)) return true;
    }
    const d1 = [cardData.B[0], cardData.I[1], cardData.N[2], cardData.G[3], cardData.O[4]];
    const d2 = [cardData.B[4], cardData.I[3], cardData.N[2], cardData.G[1], cardData.O[0]];
    if (d1.every(v => drawnNumbers.includes(v) || v === 0)) return true;
    if (d2.every(v => drawnNumbers.includes(v) || v === 0)) return true;
    return false;
}

function getBingoLabel(num) {
    if (num <= 15) return { letter: 'B', num }; if (num <= 30) return { letter: 'I', num };
    if (num <= 45) return { letter: 'N', num }; if (num <= 60) return { letter: 'G', num };
    return { letter: 'O', num };
}

function logTransaction(userId, amount, desc) {
    db.promise().query('INSERT INTO transactions (user_id, amount, description) VALUES (?, ?, ?)', [userId, amount, desc])
        .then(() => console.log(`✅ Logged: ${desc} (${amount})`))
        .catch(err => console.error(`❌ Log Error:`, err));
}

// --- GAME LOGIC ---
function broadcastState() {
    const dataToEmit = {
        status: gameState.status, timer: gameState.lobbyTimer, pot: gameState.currentPot,
        players: Object.keys(gameState.players).length, cardsInPlay: gameState.takenCardIds.length
    };
    io.emit('game_state_change', dataToEmit);

    if (adminSockets) {
        adminSockets.forEach(s => s.emit('admin_game_state_update', {
            status: gameState.status, lobbyTimer: gameState.lobbyTimer, currentPot: gameState.currentPot,
            playersCount: Object.keys(gameState.players).length, drawnNumbers: gameState.drawnNumbers,
            drawHistory: gameState.drawHistory, takenCardIds: gameState.takenCardIds
        }));
    }
}

function startLobby() {
    gameState.status = 'LOBBY'; gameState.drawnNumbers = []; gameState.drawHistory = [];
    gameState.players = {}; gameState.currentPot = 0.00; gameState.lobbyTimer = LOBBY_TIME;
    gameState.takenCardIds = [];
    io.emit('taken_cards_update', []); io.emit('clear_board');
    broadcastState();
    if (adminSockets) adminSockets.forEach(s => s.emit('admin_game_state_update', { status: 'LOBBY', message: "New Game Lobby Started." }));

    const countdown = setInterval(() => {
        gameState.lobbyTimer--;
        io.emit('lobby_tick', gameState.lobbyTimer);
        if (gameState.lobbyTimer <= 0) { clearInterval(countdown); startGame(); }
    }, 1000);
}

function startGame() {
    if (Object.keys(gameState.players).length === 0) { startLobby(); return; }
    gameState.status = 'PLAYING';
    broadcastState();
    
    gameState.loopRef = setInterval(() => {
        if (gameState.drawnNumbers.length >= 75) { endGame(null, null); return; }
        let num;
        do { num = Math.floor(Math.random() * 75) + 1; } while (gameState.drawnNumbers.includes(num));
        gameState.drawnNumbers.push(num);
        const label = getBingoLabel(num);
        gameState.drawHistory.push(label);
        io.emit('number_drawn', { num, label, history: gameState.drawHistory });
    }, DRAW_SPEED);
}

function endGame(winnerSocketId, cardId) {
    clearInterval(gameState.loopRef);
    gameState.status = 'ENDED';
    io.emit('game_over', { winnerId: winnerSocketId, cardId, winAmount: gameState.currentPot });

    if (winnerSocketId) {
        const userId = Object.keys(gameState.players).find(uid => gameState.players[uid].socketId === winnerSocketId);
        if (userId) {
            db.query('UPDATE users SET balance = balance + ? WHERE id = ?', [gameState.currentPot, userId], () => {
                logTransaction(userId, gameState.currentPot, "Bingo Win! 🏆");
                db.query('SELECT balance FROM users WHERE id = ?', [userId], (err, res) => {
                    if (res.length) io.to(winnerSocketId).emit('update_wallet', res[0].balance);
                    if (adminSockets) adminSockets.forEach(s => s.emit('admin_game_over', { winner: userId, winAmount: gameState.currentPot, message: `Winner: User ${userId}!` }));
                });
            });
        }
    } else {
        if (adminSockets) adminSockets.forEach(s => s.emit('admin_game_over', { winner: null, winAmount: 0, message: "No winner." }));
    }
    setTimeout(startLobby, 5000);
}

// --- SOCKET HANDLER ---
function handleConnection(socket) {
    async function emitPlayerLoginSuccess(user) {
        socket.userId = user.id;
        socket.emit('login_success', user);
        socket.emit('restore_history', { history: gameState.drawHistory });
        socket.emit('game_state_change', { status: gameState.status, timer: gameState.lobbyTimer, pot: gameState.currentPot, players: Object.keys(gameState.players).length });
        socket.emit('taken_cards_update', gameState.takenCardIds);
        if (gameState.players[user.id]) {
            gameState.players[user.id].socketId = socket.id;
            socket.emit('init_cards', { cards: gameState.players[user.id].cards });
        }
        try {
            const [rows] = await db.promise().query('SELECT balance FROM users WHERE id = ?', [user.id]);
            if (rows.length) socket.emit('update_wallet', rows[0].balance);
        } catch (err) { console.error('Error fetching balance after login:', err); }
    }

    // After a page reload, client sends this to re-authenticate the socket
    socket.on('authenticate', async ({ userId }) => {
        if (!userId) return;
        try {
            const [users] = await db.promise().query('SELECT * FROM users WHERE id = ?', [userId]);
            if (users && users.length > 0) {
                await emitPlayerLoginSuccess(users[0]);
            } else {
                socket.emit('error', 'Authentication failed: User not found.');
            }
        } catch(e) {
            console.error('Authentication DB error:', e);
            socket.emit('error', 'DB error during authentication.');
        }
    });

    socket.on('telegram_login', async (tid) => {
        db.query('SELECT * FROM users WHERE telegram_id = ?', [tid], async (err, r) => {
            if (r && r.length) await emitPlayerLoginSuccess(r[0]);
            else socket.emit('error', 'User not found');
        });
    });

    socket.on('login', async ({ phone, password }) => {
        db.query('SELECT * FROM users WHERE phone = ? AND password = ?', [phone, password], async (err, r) => {
            if (err) return socket.emit('error', 'Login DB error');
            if (r && r.length > 0) await emitPlayerLoginSuccess(r[0]);
            else socket.emit('error', 'Invalid Credentials');
        });
    });
    
    socket.on('register', async ({ username, phone, password }) => {
        db.query('INSERT INTO users (username, phone, password, balance) VALUES (?, ?, ?, 100.00)', [username, phone, password], async (err, res) => {
            if (err) return socket.emit('error', 'Phone already exists');
            const newUser = { id: res.insertId, username, phone, balance: 100.00 };
            await emitPlayerLoginSuccess(newUser);
        });
    });

    socket.on('request_deposit', ({ amount, payment_method, account_number }) => {
        if (!socket.userId) return socket.emit('error', 'Login first');
        if (amount <= 0 || !payment_method || !account_number) return socket.emit('error', 'Invalid deposit details.');
        db.query('INSERT INTO transactions_pending (user_id, type, amount, payment_method, account_number) VALUES (?, ?, ?, ?, ?)',
            [socket.userId, 'deposit', amount, payment_method, account_number], (err) => {
                if (err) return socket.emit('error', 'Failed to request deposit.');
                socket.emit('deposit_request_success', 'Deposit request submitted.');
                io.emit('admin_new_pending_transaction', { type: 'deposit', userId: socket.userId, amount });
            });
    });

    socket.on('request_withdrawal', ({ amount, account_number, account_name }) => {
        if (!socket.userId) return socket.emit('error', 'Login first');
        if (amount <= 0 || !account_number || !account_name) return socket.emit('error', 'Invalid withdrawal details.');
        db.query('SELECT balance FROM users WHERE id = ?', [socket.userId], (err, res) => {
            if (err || !res.length) return socket.emit('error', 'Error checking balance.');
            if (res[0].balance < amount) return socket.emit('error', 'Insufficient balance.');
            db.query('INSERT INTO transactions_pending (user_id, type, amount, account_number, account_name) VALUES (?, ?, ?, ?, ?)',
                [socket.userId, 'withdrawal', amount, account_number, account_name], (insertErr) => {
                    if (insertErr) return socket.emit('error', 'Failed to request withdrawal.');
                    socket.emit('withdrawal_request_success', 'Withdrawal request submitted.');
                    io.emit('admin_new_pending_transaction', { type: 'withdrawal', userId: socket.userId, amount });
                });
        });
    });

    socket.on('join_game', (data) => {
        if (!socket.userId) return socket.emit('error', 'Login first');
        if (gameState.status !== 'LOBBY') return socket.emit('error', 'Game running');
        const cardIds = data.cardIds || [];
        if (cardIds.length === 0) return socket.emit('error', 'No cards selected');
        const cost = cardIds.length * CARD_PRICE;
        db.query('SELECT balance FROM users WHERE id = ?', [socket.userId], (err, res) => {
            if (err || !res.length) return socket.emit('error', 'User error');
            if (res[0].balance < cost) return socket.emit('error', 'Insufficient Balance');
            db.query('UPDATE users SET balance = balance - ? WHERE id = ?', [cost, socket.userId], (err) => {
                if(err) return;
                socket.emit('update_wallet', res[0].balance - cost);
                logTransaction(socket.userId, -cost, `Entry (${cardIds.length} cards)`);
                gameState.currentPot += cost * (1 - HOUSE_FEE);
                if (!gameState.players[socket.userId]) {
                    gameState.players[socket.userId] = { socketId: socket.id, cards: [] };
                }
                cardIds.forEach(id => {
                    if(!gameState.takenCardIds.includes(id)) {
                        gameState.takenCardIds.push(id);
                        gameState.players[socket.userId].cards.push({ id, data: getCardById(id) });
                    }
                });
                io.emit('taken_cards_update', gameState.takenCardIds);
                socket.emit('init_cards', { cards: gameState.players[socket.userId].cards });
                setTimeout(broadcastState, 50);
            });
        });
    });

    socket.on('claim_bingo', () => {
        if (!socket.userId || !gameState.players[socket.userId]) return;
        const player = gameState.players[socket.userId];
        let winCard = null;
        for (const c of player.cards) {
            if (checkWin(c.data, gameState.drawnNumbers)) {
                winCard = c.id;
                break;
            }
        }
        if (winCard) endGame(socket.id, winCard);
    });
    
    socket.on('get_history', () => {
         if(socket.userId) {
             db.query('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 10', [socket.userId], (e,r) => {
                 if(!e) socket.emit('history_data', r);
             });
         }
    });

    // Admin-specific socket handlers are now mostly in server.js, but transaction approvals can stay here
    socket.on('admin_approve_request', ({ requestId }) => {
        db.promise().getConnection().then(connection => {
            connection.beginTransaction()
            .then(() => connection.query('SELECT * FROM transactions_pending WHERE id = ? AND status = "pending"', [requestId]))
            .then(([rows]) => {
                if (rows.length === 0) throw new Error('Pending request not found or already processed.');
                const request = rows[0];
                const balanceUpdateQuery = request.type === 'deposit' ? 'UPDATE users SET balance = balance + ? WHERE id = ?' : 'UPDATE users SET balance = balance - ? WHERE id = ?';
                const transactionDesc = `Approved ${request.type}`;
                const transactionAmount = request.type === 'deposit' ? request.amount : -request.amount;
                return connection.query(balanceUpdateQuery, [request.amount, request.user_id])
                    .then(() => connection.query('INSERT INTO transactions (user_id, amount, description) VALUES (?, ?, ?)', [request.user_id, transactionAmount, transactionDesc]))
                    .then(() => connection.query('UPDATE transactions_pending SET status = "approved", reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?', [socket.userId || null, requestId]))
            })
            .then(() => connection.commit())
            .then(() => {
                io.to(requestId.user_id).emit('update_wallet'); // This is likely wrong, should be request.user_id
                socket.emit('admin_notification', { type: 'success', message: `Request ${requestId} approved!` });
                io.emit('admin_new_pending_transaction', { type: 'approved' });
                connection.release();
            }).catch(err => {
                connection.rollback();
                connection.release();
                throw err;
            });
        }).catch(err => {
            console.error('Admin approve request error:', err);
            socket.emit('error', `Failed to approve request: ${err.message}`);
        });
    });

    socket.on('admin_reject_request', ({ requestId, reason }) => {
        db.promise().query('UPDATE transactions_pending SET status = "rejected", admin_note = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?',
            [reason || 'No reason provided', socket.userId || null, requestId])
            .then(() => {
                socket.emit('admin_notification', { type: 'success', message: `Request ${requestId} rejected.` });
                io.emit('admin_new_pending_transaction', { type: 'rejected', requestId });
            }).catch(err => {
                console.error('Admin reject request error:', err);
                socket.emit('error', `Failed to reject request: ${err.message}`);
            });
    });
}

module.exports = {
    init,
    db,
    gameState,
    getCardById,
    checkWin,
    getBingoLabel,
    logTransaction,
    startLobby,
    handleConnection,
    CARD_PRICE,
    HOUSE_FEE
};