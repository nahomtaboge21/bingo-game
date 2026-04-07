require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const bodyParser = require('body-parser');
const cors = require('cors');
const TelegramBot = require('node-telegram-bot-api');
const bingoUtils = require('./bingoUtils');

// Initialize Admin Activities Table
bingoUtils.db.promise().query(`
            CREATE TABLE IF NOT EXISTS admin_activities (
                id INT AUTO_INCREMENT PRIMARY KEY,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                message TEXT NOT NULL,
                type VARCHAR(50),
                user_id INT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
            )
        `)
    .then(() => {
        console.log("✅ Admin Activities table checked/created.");
    }).catch(err => {
        console.error("❌ Error ensuring Admin Activities table exists:", err);
    });

console.log("Admin Activities table setup initiated.");

// --- CONFIGURATION ---
const BOT_TOKEN = process.env.BOT_TOKEN || 'YOUR_TELEGRAM_BOT_TOKEN';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin';

let bot = null;
if (BOT_TOKEN && BOT_TOKEN !== 'YOUR_TELEGRAM_BOT_TOKEN') {
    bot = new TelegramBot(BOT_TOKEN, { polling: true });
    console.log("✅ Bot Active");
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
const adminSockets = new Set();

async function addAdminLiveActivity(message, type = 'game', userId = null) {
    try {
        const [result] = await bingoUtils.db.promise().query(
            'INSERT INTO admin_activities (message, type, user_id) VALUES (?, ?, ?)',
            [message, type, userId]
        );
        console.log(`✅ Added live activity to DB: ${message} (ID: ${result.insertId}, User: ${userId})`);

        let userName = null;
        let userPhone = null;
        if (userId) {
            const [users] = await bingoUtils.db.promise().query('SELECT username, phone FROM users WHERE id = ?', [userId]);
            if (users.length > 0) {
                userName = users[0].username;
                userPhone = users[0].phone;
            }
        }
        
        const activity = { id: result.insertId, timestamp: new Date().toISOString(), message, type, user_id: userId, userName, userPhone };
        adminSockets.forEach(s => s.emit('admin_live_activity_update', activity));
    } catch (err) {
        console.error("Error adding admin live activity to DB:", err);
    }
}

app.use(cors());
app.use(bodyParser.json());
app.use(express.static(__dirname));

// --- ROUTES ---
app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));
app.get('/admin', (req, res) => res.sendFile(__dirname + '/admin.html'));

// --- API ROUTES for Auth & Wallet (from client) ---
app.post('/api/login', (req, res) => {
    const { phone, password } = req.body;
    if (!phone || !password) {
        return res.status(400).json({ success: false, message: 'Phone and password are required.' });
    }
    bingoUtils.db.query('SELECT * FROM users WHERE phone = ? AND password = ?', [phone, password], (err, results) => {
        if (err) {
            console.error("Login API error:", err);
            return res.status(500).json({ success: false, message: 'Database error during login.' });
        }
        if (results.length > 0) {
            res.json({ success: true, user: results[0] });
        } else {
            res.status(401).json({ success: false, message: 'Invalid credentials.' });
        }
    });
});

app.post('/api/signup', (req, res) => {
    const { phone, password, username } = req.body;
    if (!phone || !password || !username) {
        return res.status(400).json({ success: false, message: 'Username, phone, and password are required.' });
    }
    bingoUtils.db.query('INSERT INTO users (username, phone, password, balance) VALUES (?, ?, ?, 100.00)', [username, phone, password], (err, result) => {
        if (err) {
            if (err.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({ success: false, message: 'An account with this phone number already exists.' });
            }
            console.error("Signup API error:", err);
            return res.status(500).json({ success: false, message: 'Database error during signup.' });
        }
        res.json({ success: true, message: 'Signup successful! You can now log in.' });
    });
});

app.post('/api/change_password', (req, res) => {
    const { userId, oldPassword, newPassword } = req.body;
    // Note: Passwords should be hashed in a real app. This is insecure.
    bingoUtils.db.query('SELECT * FROM users WHERE id = ? AND password = ?', [userId, oldPassword], (err, results) => {
        if (err || results.length === 0) {
            return res.json({ success: false, message: "Old password is not correct." });
        }
        bingoUtils.db.query('UPDATE users SET password = ? WHERE id = ?', [newPassword, userId], (updateErr) => {
            if (updateErr) {
                return res.json({ success: false, message: "Error updating password." });
            }
            res.json({ success: true, message: "Password updated successfully." });
        });
    });
});


// --- INITIALIZE BINGO UTILS ---
bingoUtils.init({
    io,
    adminSockets,
    addAdminLiveActivity
});

// --- START GAME ---
bingoUtils.startLobby();

// --- SOCKET CONNECTION ---
io.use((socket, next) => {
    const { username, password } = socket.handshake.auth;
    if (username && password) {
        if (username === ADMIN_USER && password === ADMIN_PASS) {
            socket.isAdmin = true;
            return next();
        }
        return next(new Error('Unauthorized admin access'));
    }
    return next();
});

io.on('connection', async (socket) => {
    if (socket.isAdmin) {
        adminSockets.add(socket);
        const { gameState } = bingoUtils;
        socket.emit('admin_initial_game_state', {
            status: gameState.status, lobbyTimer: gameState.lobbyTimer, currentPot: gameState.currentPot,
            playersCount: Object.keys(gameState.players).length, drawnNumbers: gameState.drawnNumbers,
            drawHistory: gameState.drawHistory, takenCardIds: gameState.takenCardIds,
            message: `Current Game Status: ${gameState.status}`
        });

        try {
            const [activities] = await bingoUtils.db.promise().query(
                `SELECT aa.id, aa.timestamp, aa.message, aa.type, aa.user_id, u.username as userName, u.phone as userPhone
                 FROM admin_activities aa LEFT JOIN users u ON aa.user_id = u.id
                 ORDER BY aa.timestamp DESC LIMIT 20`
            );
            socket.emit('admin_live_activity_history', activities.reverse());
        } catch (err) {
            console.error("Error fetching admin live activity history for new connection:", err);
            socket.emit('admin_live_activity_history', []);
        }

        socket.on('disconnect', () => { adminSockets.delete(socket); console.log(`Admin Disconnected: ${socket.id}`); });

        socket.on('admin_request', async (req) => {
            try {
                if (req.type === 'stats') {
                    const [[{ totalUsers }]] = await bingoUtils.db.promise().query('SELECT COUNT(*) as totalUsers FROM users');
                    const [[{ totalDeposits }]] = await bingoUtils.db.promise().query("SELECT SUM(amount) as totalDeposits FROM transactions WHERE amount > 0");
                    const [[{ totalWithdrawals }]] = await bingoUtils.db.promise().query("SELECT SUM(amount) as totalWithdrawals FROM transactions WHERE amount < 0");
                    socket.emit('admin_data_response', { type: 'stats', data: { totalUsers, totalDeposits: totalDeposits || 0, totalWithdrawals: Math.abs(totalWithdrawals || 0) }});
                } else if (req.type === 'users') {
                    const searchTerm = req.searchTerm;

                    let query = 'SELECT id, username, phone, balance FROM users';
                    let queryParams = [];
                    if (searchTerm) {
                        query += ' WHERE username LIKE ? OR phone LIKE ?';
                        queryParams.push(`%${searchTerm}%`, `%${searchTerm}%`);
                    }
                    query += ' ORDER BY id DESC';

                    const [users] = await bingoUtils.db.promise().query(query, queryParams);

                    socket.emit('admin_data_response', { type: 'users', data: users });
                } else if (req.type === 'transactions') {
                    const [txs] = await bingoUtils.db.promise().query(
                        `SELECT t.*, u.username 
                         FROM transactions t 
                         JOIN users u ON t.user_id = u.id 
                         WHERE t.description LIKE 'Deposit%' OR t.description LIKE 'Withdrawal%'
                         ORDER BY t.created_at DESC LIMIT 100`
                    );
                    socket.emit('admin_data_response', { type: 'transactions', data: txs });
                }
            } catch (err) {
                console.error("Admin request error:", err);
                socket.emit('admin_error', { message: 'A database error occurred.' });
            }
        });
        
        socket.on('admin_action', (req) => {
            if (req.action === 'deposit') {
                bingoUtils.db.query('UPDATE users SET balance = balance + ? WHERE id = ?', [req.amount, req.userId], () => {
                    bingoUtils.logTransaction(req.userId, req.amount, `Deposit by admin`);
                    addAdminLiveActivity(`Admin deposited ${req.amount} ETB to User ${req.userId}`, 'admin-deposit', req.userId);
                });
            } else if (req.action === 'withdraw') {
                bingoUtils.db.query('UPDATE users SET balance = balance - ? WHERE id = ?', [req.amount, req.userId], () => {
                    bingoUtils.logTransaction(req.userId, -req.amount, `Withdrawal by admin`);
                    addAdminLiveActivity(`Admin withdrew ${req.amount} ETB from User ${req.userId}`, 'admin-withdrawal', req.userId);
                });
            }
        });
        return;
    }

    // For player connections, delegate to bingoUtils.handleConnection
    bingoUtils.handleConnection(socket);
});

server.listen(3000, () => console.log("✅ Server Running on 3000"));