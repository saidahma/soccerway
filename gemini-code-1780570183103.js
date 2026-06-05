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

// ============ 2. DATA FETCH (2011-2012 MAVSUMI) ============
async function fetchAndSaveSoccerwayData() {
    const matchCountCheck = await Match.count();
    if (matchCountCheck > 0) {
        console.log("ℹ️ O'yinlar allaqachon bazada mavjud.");
        return;
    }

    console.log("⏳ Openfootball-dan 2011-2012 mavsumi ma'lumotlari yuklanmoqda...");
    const url = 'https://raw.githubusercontent.com/openfootball/football.json/master/2011-12/en.1.json';
    
    try {
        const { data } = await axios.get(url);
        if (!data.matches || !Array.isArray(data.matches)) {
            throw new Error("JSON fayl strukturasi o'zgargan.");
        }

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
        console.log(`✅ Jami ${matchesToInsert.length} ta o'yin muvaffaqiyatli bazaga yuklandi!`);
        
    } catch (err) {
        console.log("⚠️ Ma'lumot yuklashda xatolik yuz berdi. Mock ma'lumotlar yuklanmoqda...");
        await insertMockData();
    }
}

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

// ============ 3. REST API ENDPOINT WITH PURE SQL LOGIC ============
app.get('/api/standings', async (req, res) => {
    const { from, to } = req.query;
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

    if (from && !dateRegex.test(from)) return res.status(400).json({ error: "Sana formati xato (Y-m-d)." });
    if (to && !dateRegex.test(to)) return res.status(400).json({ error: "Sana formati xato (Y-m-d)." });

    let dateFilter = '';
    if (from && to) {
        dateFilter = `WHERE m.matchDate BETWEEN '${from}' AND '${to}'`;
    } else if (from) {
        dateFilter = `WHERE m.matchDate >= '${from}'`;
    } else if (to) {
        dateFilter = `WHERE m.matchDate <= '${to}'`;
    }

    const sqlQuery = `
        SELECT 
            t.name AS team,
            COUNT(*) AS played,
            SUM(CASE WHEN stats.isHome = 1 AND stats.myScore > stats.oppScore THEN 1 WHEN stats.isHome = 0 AND stats.myScore > stats.oppScore THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN stats.myScore = stats.oppScore THEN 1 ELSE 0 END) AS draws,
            SUM(CASE WHEN stats.isHome = 1 AND stats.myScore < stats.oppScore THEN 1 WHEN stats.isHome = 0 AND stats.myScore < stats.oppScore THEN 1 ELSE 0 END) AS losses,
            SUM(CASE 
                WHEN stats.myScore > stats.oppScore THEN 3
                WHEN stats.myScore = stats.oppScore THEN 1
                ELSE 0 
            END) AS points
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
        const standings = results.map((row, index) => ({
            place: index + 1,
            ...row
        }));
        res.json(standings);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============ 4. WEB HOMEPAGE ENDPOINT (/) ============
app.get('/', async (req, res) => {
    try {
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

// ============ 5. SERVER START ============
async function initApp() {
    try {
        await sequelize.sync({ alter: true }); 
        console.log("💾 Ma'lumotlar bazasi struktura sinxronizatsiyasi tayyor.");
        
        await fetchAndSaveSoccerwayData();
        
        const PORT = 3000;
        app.listen(PORT, () => {
            console.log("🚀 Server yoqildi: http://localhost:" + PORT);
            console.log("📊 API manzili: http://localhost:" + PORT + "/api/standings");
        });
    } catch (error) {
        console.error("❌ Tizimni yuklashda xatolik yuz berdi:", error.message);
    }
}

initApp();