const express = require('express');
const { Sequelize, DataTypes, Op } = require('sequelize');
const axios = require('axios');

const app = express();
app.use(express.json());

// ============ 1. DATABASE CONFIGURATION ============
const sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: './soccerway.db',
    logging: false
});

// Modellarni aniqlash
const Team = sequelize.define('Team', {
    name: { type: DataTypes.STRING, unique: true, allowNull: false }
}, { timestamps: false });

const Match = sequelize.define('Match', {
    matchDate: { type: DataTypes.DATEONLY, allowNull: false },
    homeScore: { type: DataTypes.INTEGER, allowNull: false },
    awayScore: { type: DataTypes.INTEGER, allowNull: false }
}, { timestamps: false });

// Many-to-One munosabatlari (Topshiriqdagi DB relationships talabi)
Team.hasMany(Match, { foreignKey: 'homeTeamId' });
Team.hasMany(Match, { foreignKey: 'awayTeamId' });
Match.belongsTo(Team, { as: 'HomeTeam', foreignKey: 'homeTeamId' });
Match.belongsTo(Team, { as: 'AwayTeam', foreignKey: 'awayTeamId' });

// ============ 2. DATA FETCH (2011-2012 MAVSUMIGA MOSLANDI) ============
async function fetchAndSaveSoccerwayData() {
    const matchCountCheck = await Match.count();
    if (matchCountCheck > 0) {
        console.log(`ℹ️ Oʻyinlar allaqachon bazada mavjud (${matchCountCheck} ta). Qayta yuklash oʻtkazib yuborildi.`);
        return;
    }

    // DIQQAT: Topshiriq talabidagi 2011-12 yilgi Angliya Premyer-ligasi ma'lumotlar manbasi
    console.log('⏳ Openfootball-dan 2011-2012 mavsumi maʼlumotlari yuklanmoqda...');
    const url = 'https://raw.githubusercontent.com/openfootball/football.json/master/2011-12/en.1.json';
    
    try {
        const { data } = await axios.get(url);
        
        if (!data.matches || !Array.isArray(data.matches)) {
            throw new Error("JSON fayl strukturasi o'zgargan (matches topilmadi).");
        }

        // 1. Barcha unikal jamoalarni yig'amiz
        const uniqueTeamNames = new Set();
        for (const match of data.matches) {
            if (match.team1) uniqueTeamNames.add(match.team1);
            if (match.team2) uniqueTeamNames.add(match.team2);
        }

        // 2. Jamoalarni ommaviy (Bulk) tarzda bazaga yozamiz
        const teamsData = Array.from(uniqueTeamNames).map(name => ({ name }));
        await Team.bulkCreate(teamsData, { ignoreDuplicates: true });

        // 3. Jamoa ID-larini xotiraga (Cache) olamiz
        const dbTeams = await Team.findAll();
        const teamCache = {};
        dbTeams.forEach(team => {
            teamCache[team.name] = team.id;
        });

        // 4. Barcha o'yinlarni ommaviy yozish uchun tayyorlaymiz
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

        // 5. Bazaga ommaviy yuklash
        await Match.bulkCreate(matchesToInsert);
        console.log(`✅ Jami ${matchesToInsert.length} ta oʻyin (2011-12) muvaffaqiyatli bazaga yuklandi!`);
        
    } catch (err) {
        console.log('⚠️ Maʼlumot yuklashda xatolik: Hujjat talabi boʻyicha soxta (Mock) maʼlumotlar yuklanmoqda...');
        await insertMockData();
    }
}

// Zaxira uchun soxta ma'lumotlar (agar internet uzilsa)
async function insertMockData() {
    const teams = ['Manchester United', 'Manchester City', 'Arsenal', 'Chelsea'];
    const teamCache = {};
    for (const name of teams) {
        const [team] = await Team.findOrCreate({ where: { name } });
        teamCache[name] = team.id;
    }
    await Match.bulkCreate([
        { matchDate: '2011-08-28', homeTeamId: teamCache['Manchester United'], awayTeamId: teamCache['Arsenal'], homeScore: 8, awayScore: 2 },
        { matchDate: '2011-10-23', homeTeamId: teamCache['Manchester United'], awayTeamId: teamCache['Manchester City'], homeScore: 1, awayScore: 6 }
    ]);
}

// ============ 3. STANDINGS CALCULATOR CORE LOGIC ============
function calculateStandings(matches) {
    const standings = {};

    matches.forEach(match => {
        const home = match.HomeTeam.name;
        const away = match.AwayTeam.name;

        if (!standings[home]) standings[home] = { team: home, played: 0, wins: 0, draws: 0, losses: 0, points: 0 };
        if (!standings[away]) standings[away] = { team: away, played: 0, wins: 0, draws: 0, losses: 0, points: 0 };

        standings[home].played++;
        standings[away].played++;

        if (match.homeScore > match.awayScore) {
            standings[home].wins++; standings[home].points += 3;
            standings[away].losses++;
        } else if (match.homeScore < match.awayScore) {
            standings[away].wins++; standings[away].points += 3;
            standings[home].losses++;
        } else {
            standings[home].draws++; standings[home].points += 1;
            standings[away].draws++; standings[away].points += 1;
        }
    });

    return Object.values(standings)
        .sort((a, b) => b.points - a.points)
        .map((item, index) => ({ place: index + 1, ...item }));
}

// ============ 4. REST API ENDPOINT (/api/standings) ============
app.get('/api/standings', async (req, res) => {
    const { from, to } = req.query;
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

    // Hujjat talabi bo'yicha sanalarni qat'iy tekshirish (Validation)
    if (from && !dateRegex.test(from)) {
        return res.status(400).json({ error: "Format xato. 'from' Y-m-d formatida bo'lishi kerak." });
    }
    if (to && !dateRegex.test(to)) {
        return res.status(400).json({ error: "Format xato. 'to' Y-m-d formatida bo'lishi kerak." });
    }

    let whereClause = {};
    if (from || to) {
        whereClause.matchDate = {};
        if (from) whereClause.matchDate[Op.gte] = from;
        if (to) whereClause.matchDate[Op.lte] = to;
    }

    try {
        const matches = await Match.findAll({
            where: whereClause,
            include: [
                { model: Team, as: 'HomeTeam' },
                { model: Team, as: 'AwayTeam' }
            ]
        });

        const standings = calculateStandings(matches);
        res.json(standings);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============ 5. WEB HOMEPAGE ENDPOINT (/) ============
app.get('/', async (req, res) => {
    try {
        // Hujjat talabi bo'yicha: Natijalar sana bo'yicha tartiblangan (Sorted by date)
        const matches = await Match.findAll({
            include: [
                { model: Team, as: 'HomeTeam' },
                { model: Team, as: 'AwayTeam' }
            ],
            order: [['matchDate', 'ASC']]
        });

        let html = `
        <!DOCTYPE html>
        <html>
        <head>
            <title>Premier League 2011-2012</title>
            <style>
                body { font-family: sans-serif; margin: 30px; background: #f4f6f9; }
                h1 { text-align: center; color: #333; }
                .search-box { width: 100%; max-width: 400px; padding: 10px; margin: 20px auto; display: block; border: 1px solid #ccc; border-radius: 5px; font-size: 16px; }
                table { width: 100%; max-width: 800px; margin: 0 auto; border-collapse: collapse; background: white; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
                th, td { padding: 12px; border: 1px solid #ddd; text-align: left; }
                th { background: #3f51b5; color: white; }
                tr:nth-child(even) { background: #f9f9f9; }
            </style>
        </head>
        <body>
            <h1>⚽ Match Results (2011-2012 Season)</h1>
            <input type="text" id="filterInput" class="search-box" onkeyup="filterTable()" placeholder="Filter by Home or Away Team...">
            
            <table id="matchTable">
                <thead>
                    <tr>
                        <th>Date</th>
                        <th>Home Team</th>
                        <th>Away Team</th>
                        <th>Score</th>
                    </tr>
                </thead>
                <tbody>`;

        matches.forEach(m => {
            html += `
                <tr class="match-row" data-home="${m.HomeTeam.name}" data-away="${m.AwayTeam.name}">
                    <td>${m.matchDate}</td>
                    <td><strong>${m.HomeTeam.name}</strong></td>
                    <td><strong>${m.AwayTeam.name}</strong></td>
                    <td>${m.homeScore} - ${m.awayScore}</td>
                </tr>`;
        });

        html += `
                </tbody>
            </table>

            <script>
            function filterTable() {
                let input = document.getElementById('filterInput').value.toLowerCase();
                let rows = document.querySelectorAll('.match-row');
                
                rows.forEach(row => {
                    let home = row.getAttribute('data-home').toLowerCase();
                    let away = row.getAttribute('data-away').toLowerCase();
                    if (home.includes(input) || away.includes(input)) {
                        row.style.display = "";
                    } else {
                        row.style.display = "none";
                    }
                });
            }
            </script>
        </body>
        </html>`;

        res.send(html);
    } catch (err) {
        res.status(500).send("Xatolik yuz berdi: " + err.message);
    }
});

// ============ 6. SERVER START ============
async function initApp() {
    try {
        await sequelize.sync({ alter: true }); 
        console.log('💾 Maʼlumotlar bazasi struktura sinxronizatsiyasi tayyor.');
        
        await fetchAndSaveSoccerwayData();
        
        const PORT = 3000;
        app.listen(PORT, () => {
            console.log("🚀 Server yoqildi: http://localhost:" + PORT);
            console.log("📊 API manzili: http://localhost:" + PORT + "/api/standings");
        });
    } catch (error) {
        console.error('❌ Tizimni yuklashda xatolik yuz berdi:', error.message);
    }
}

initApp();