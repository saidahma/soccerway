const express = require('express');
const { Sequelize, DataTypes, Op } = require('sequelize');
const axios = require('axios');
const session = require('express-session'); // Kirgan odamni eslab qolish uchun

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true })); // Formadan keladigan ma'lumotlarni o'qish uchun

// 1. Sessiyani yoqamiz (Foydalanuvchi "kirgan" holatda turishini ta'minlaydi)
app.use(session({
    secret: 'my_super_secret_key_123',
    resave: false,
    saveUninitialized: true
}));

// ============ DATABASE CONFIGURATION ============
const sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: './soccerway.db',
    logging: false
});

const Team = sequelize.define('Team', {
    name: { type: DataTypes.STRING, unique: true, allowNull: false }
}, { timestamps: false });

const Match = sequelize.define('Match', {
    matchDate: { type: DataTypes.DATEONLY, allowNull: false },
    homeScore: { type: DataTypes.INTEGER, allowNull: false },
    awayScore: { type: DataTypes.INTEGER, allowNull: false }
}, { timestamps: false });

Team.hasMany(Match, { foreignKey: 'homeTeamId' });
Team.hasMany(Match, { foreignKey: 'awayTeamId' });
Match.belongsTo(Team, { as: 'HomeTeam', foreignKey: 'homeTeamId' });
Match.belongsTo(Team, { as: 'AwayTeam', foreignKey: 'awayTeamId' });

// ============ ODDYIY USERS (LOGIN MA'LUMOTLARI) ============
// Tekshirish uchun tayyor login va parol (Bazada saqlash ham shart emas, xotirada turadi)
const ADMIN_USER = {
    username: "admin",
    password: "123"
};

// Sayt himoyachisi (Middleware). Kirgan bo'lsa o'tkazadi, kirmagan bo'lsa login sahifasini ko'rsatadi
function checkAuth(req, res, next) {
    if (req.session && req.session.user) {
        return next();
    }
    // Agar kirmagan bo'lsa, srazu chiroyli Login Formasini ko'rsatamiz
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Login</title>
            <style>
                body { font-family: sans-serif; background: #f4f6f9; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
                .login-box { background: white; padding: 30px; border-radius: 8px; box-shadow: 0 4px 10px rgba(0,0,0,0.1); width: 100%; max-width: 320px; }
                h2 { text-align: center; color: #333; margin-bottom: 20px; }
                input { width: 93%; padding: 10px; margin-bottom: 15px; border: 1px solid #ccc; border-radius: 4px; font-size: 14px; }
                button { width: 100%; padding: 10px; background: #3f51b5; color: white; border: none; border-radius: 4px; font-size: 16px; cursor: pointer; font-weight: bold; }
                button:hover { background: #303f9f; }
                .error { color: red; font-size: 14px; text-align: center; margin-bottom: 10px; }
            </style>
        </head>
        <body>
            <div class="login-box">
                <h2>🔐 Tizimga kirish</h2>
                <form action="/auth/login" method="POST">
                    <input type="text" name="username" placeholder="Login (admin)" required>
                    <input type="password" name="password" placeholder="Parol (123)" required>
                    <button type="submit">Kirish</button>
                </form>
            </div>
        </body>
        </html>
    `);
}

// ============ AUTH ENDPOINTS (LOGIN / LOGOUT) ============

// 1. Login qilish tarmog'i
app.post('/auth/login', (req, res) => {
    const { username, password } = req.body;

    // Login va parolni oddiy tekshiramiz
    if (username === ADMIN_USER.username && password === ADMIN_USER.password) {
        req.session.user = username; // Sessiyaga yozib qo'yamiz (Eslab qoladi)
        return res.redirect('/'); // Asosiy sahifaga qaytadi
    } else {
        return res.send("<h2>❌ Login yoki parol xato!</h2><a href='/'>Orqaga qaytish</a>");
    }
});

// 2. Tizimdan chiqish (Logout) tarmog'i
app.get('/auth/logout', (req, res) => {
    req.session.destroy(() => { // Sessiyani o'chirib tashlaymiz
        res.redirect('/'); // Bosh sahifaga qaytsa, u yerda yana login so'raydi
    });
});

// ============ DATA FETCH LOGIC ============
async function fetchAndSaveSoccerwayData() {
    const matchCountCheck = await Match.count();
    if (matchCountCheck > 0) return;

    console.log("⏳ Openfootball-dan ma'lumotlar yuklanmoqda...");
    const url = 'https://raw.githubusercontent.com/openfootball/football.json/master/2011-12/en.1.json';
    try {
        const { data } = await axios.get(url);
        const uniqueTeamNames = new Set();
        for (const match of data.matches) {
            if (match.team1) uniqueTeamNames.add(match.team1);
            if (match.team2) uniqueTeamNames.add(match.team2);
        }
        const teamsData = Array.from(uniqueTeamNames).map(name => ({ name }));
        await Team.bulkCreate(teamsData, { ignoreDuplicates: true });

        const dbTeams = await Team.findAll();
        const teamCache = {};
        dbTeams.forEach(team => { teamCache[team.name] = team.id; });

        const matchesToInsert = [];
        for (const match of data.matches) {
            if (!match.score || match.score.ft === undefined) continue;
            matchesToInsert.push({
                matchDate: match.date,
                homeTeamId: teamCache[match.team1],
                awayTeamId: teamCache[match.team2],
                homeScore: match.score.ft[0],
                awayScore: match.score.ft[1]
            });
        }
        await Match.bulkCreate(matchesToInsert);
        console.log(`✅ Jami ${matchesToInsert.length} ta o'yin yuklandi.`);
    } catch (err) {
        console.log("⚠️ Yuklashda xato.");
    }
}

// ============ REST API ENDPOINT WITH PURE SQL LOGIC ============
app.get('/api/standings', checkAuth, async (req, res) => {
    const { from, to } = req.query;
    let dateFilter = '';
    if (from && to) dateFilter = `WHERE m.matchDate BETWEEN '${from}' AND '${to}'`;

    const sqlQuery = `
        SELECT 
            t.name AS team,
            COUNT(*) AS played,
            SUM(CASE WHEN stats.isHome = 1 AND stats.myScore > stats.oppScore THEN 1 WHEN stats.isHome = 0 AND stats.myScore > stats.oppScore THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN stats.myScore = stats.oppScore THEN 1 ELSE 0 END) AS draws,
            SUM(CASE WHEN stats.isHome = 1 AND stats.myScore < stats.oppScore THEN 1 WHEN stats.isHome = 0 AND stats.myScore < stats.oppScore THEN 1 ELSE 0 END) AS losses,
            SUM(CASE WHEN stats.myScore > stats.oppScore THEN 3 WHEN stats.myScore = stats.oppScore THEN 1 ELSE 0 END) AS points
        FROM (
            SELECT homeTeamId AS teamId, homeScore AS myScore, awayScore AS oppScore, 1 AS isHome FROM Matches m ${dateFilter}
            UNION ALL
            SELECT awayTeamId AS teamId, awayScore AS myScore, homeScore AS oppScore, 0 AS isHome FROM Matches m ${dateFilter}
        ) AS stats
        JOIN Teams t ON t.id = stats.teamId
        GROUP BY stats.teamId
        ORDER BY points DESC, wins DESC;
    `;

    try {
        const results = await sequelize.query(sqlQuery, { type: Sequelize.QueryTypes.SELECT });
        const standings = results.map((row, index) => ({ place: index + 1, ...row }));
        res.json(standings);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============ WEB HOMEPAGE ENDPOINT (/) ============
app.get('/', checkAuth, async (req, res) => {
    try {
        const matches = await Match.findAll({
            include: [{ model: Team, as: 'HomeTeam' }, { model: Team, as: 'AwayTeam' }],
            order: [['matchDate', 'ASC']]
        });

        let html = `
        <!DOCTYPE html>
        <html>
        <head>
            <title>Premier League 2011-2012</title>
            <style>
                body { font-family: sans-serif; margin: 30px; background: #f4f6f9; }
                .header-bar { display: flex; justify-content: space-between; align-items: center; max-width: 800px; margin: 0 auto 20px; background: white; padding: 10px 20px; box-shadow: 0 2px 4px rgba(0,0,0,0.05); border-radius: 5px;}
                h1 { text-align: center; color: #333; }
                .logout-btn { background: #e91e63; color: white; padding: 8px 15px; text-decoration: none; border-radius: 5px; font-weight: bold; font-size: 14px; }
                table { width: 100%; max-width: 800px; margin: 0 auto; border-collapse: collapse; background: white; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
                th, td { padding: 12px; border: 1px solid #ddd; text-align: left; }
                th { background: #3f51b5; color: white; }
                tr:nth-child(even) { background: #f9f9f9; }
            </style>
        </head>
        <body>
            <div class="header-bar">
                <span>👤 Foydalanuvchi: <strong>${req.session.user}</strong></span>
                <a href="/auth/logout" class="logout-btn">Chiqish (Logout)</a>
            </div>
            <h1>⚽ Match Results (2011-2012 Season)</h1>
            <table>
                <thead><tr><th>Date</th><th>Home Team</th><th>Away Team</th><th>Score</th></tr></thead>
                <tbody>`;

        matches.forEach(m => {
            html += `<tr><td>${m.matchDate}</td><td><strong>${m.HomeTeam.name}</strong></td><td><strong>${m.AwayTeam.name}</strong></td><td>${m.homeScore} - ${m.awayScore}</td></tr>`;
        });

        html += `</tbody></table></body></html>`;
        res.send(html);
    } catch (err) {
        res.status(500).send("Xatolik: " + err.message);
    }
});

// ============ SERVER START ============
async function initApp() {
    try {
        await sequelize.sync({ alter: true }); 
        console.log("💾 Ma'lumotlar bazasi tayyor.");
        await fetchAndSaveSoccerwayData();
        app.listen(3000, () => console.log("🚀 Server yoqildi: http://localhost:3000"));
    } catch (error) {
        console.error("❌ Xatolik:", error.message);
    }
}

initApp();