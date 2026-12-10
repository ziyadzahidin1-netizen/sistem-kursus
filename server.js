const express = require('express');
const path = require('path');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { Pool } = require('pg');

if (process.env.NODE_ENV !== 'production') {
    require('dotenv').config();
}

const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

app.use(express.static(path.join(__dirname), {
    maxAge: '1h',
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    }
}));

let memoryApplications = [];
let memoryAdminModules = {};
let memoryKertasPerakuanList = [];
let memorySorotan = [];

let cachedCoursesLight = null;
let cachedCoursesImages = {};
let cachedCoursesTimestamp = 0;
const COURSES_CACHE_TTL = 5 * 60 * 1000;

function invalidateCoursesCache() {
    cachedCoursesLight = null;
    cachedCoursesImages = {};
    cachedCoursesTimestamp = 0;
}

let poolInstance = null;
let courseColumnsEnsured = false;

function getDb() {
    if (poolInstance) return poolInstance;

    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
        console.error("Database Error: DATABASE_URL tidak ditemui dalam Environment Variables!");
        return null;
    }

    try {
        poolInstance = new Pool({
            connectionString: dbUrl,
            ssl: false
        });
        ensureCourseColumns(poolInstance).catch(() => {});
        return poolInstance;
    } catch (err) {
        console.error("PostgreSQL Init Error:", err.message);
        return null;
    }
}

const tableColumnsCache = {};

async function ensureCourseColumns(db) {
    if (!db || courseColumnsEnsured) return;
    try {
        await db.query(`
            ALTER TABLE courses
            ADD COLUMN IF NOT EXISTS rujukan_nombor TEXT,
            ADD COLUMN IF NOT EXISTS rujukan_kami TEXT,
            ADD COLUMN IF NOT EXISTS masa_pendaftaran TEXT
        `);
        await db.query(`
            ALTER TABLE applications
            ADD COLUMN IF NOT EXISTS kursus_id TEXT,
            ADD COLUMN IF NOT EXISTS tarikh_lulus TEXT,
            ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS ulasan_admin TEXT
        `);
        await db.query(`
            UPDATE courses
            SET rujukan_nombor = id::text,
                rujukan_kami = 'MOSTI.500-8/2/1 JLD (' || id::text || ')'
            WHERE rujukan_nombor IS NULL OR TRIM(rujukan_nombor) = ''
        `);
        delete tableColumnsCache['courses'];
        delete tableColumnsCache['applications'];
        courseColumnsEnsured = true;
    } catch (e) {
        console.warn("Ralat pastikan kolum:", e.message);
    }
}

async function getTableColumns(db, tableName) {
    if (tableColumnsCache[tableName]) return tableColumnsCache[tableName];
    try {
        const res = await db.query(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
            [tableName]
        );
        const cols = res.rows.map(r => r.column_name);
        if (cols.length > 0) tableColumnsCache[tableName] = cols;
        return cols;
    } catch (e) {
        console.warn("Ralat semak kolum:", e.message);
        return [];
    }
}

async function filterExistingColumns(db, tableName, payload) {
    if (tableName === 'courses' || tableName === 'applications') {
        await ensureCourseColumns(db);
    }
    const existingKeys = await getTableColumns(db, tableName);
    if (!existingKeys || existingKeys.length === 0) return payload;

    const filteredPayload = {};
    for (const key of Object.keys(payload)) {
        if (existingKeys.includes(key)) {
            filteredPayload[key] = payload[key];
        }
    }
    return filteredPayload;
}

function sanitizeIdentifier(name) {
    return String(name).replace(/[^a-zA-Z0-9_]/g, '');
}

function parseDateBackend(dateStr) {
    if (!dateStr) return null;
    const str = String(dateStr).trim();

    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
        return new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]), 0, 0, 0, 0);
    }

    const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (dmyMatch) {
        return new Date(Number(dmyMatch[3]), Number(dmyMatch[2]) - 1, Number(dmyMatch[1]), 0, 0, 0, 0);
    }

    const bulanMap = {
        januari: 0, februari: 1, mac: 2, april: 3, mei: 4, jun: 5,
        julai: 6, ogos: 7, september: 8, oktober: 9, november: 10, disember: 11
    };
    const textMatch = str.toLowerCase().match(/(\d{1,2})\s+(januari|februari|mac|april|mei|jun|julai|ogos|september|oktober|november|disember)\s+(\d{4})/);
    if (textMatch) {
        return new Date(Number(textMatch[3]), bulanMap[textMatch[2]], Number(textMatch[1]), 0, 0, 0, 0);
    }

    return null;
}

function getAppBaseUrl(req) {
    if (process.env.APP_URL) {
        return process.env.APP_URL.replace(/\/+$/, '');
    }
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.get('host');
    return `${protocol}://${host}`;
}

let sseClients = [];

app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    sseClients.push(res);

    req.on('close', () => {
        sseClients = sseClients.filter(client => client !== res);
    });
});

function broadcastEvent(data) {
    sseClients.forEach(client => {
        try {
            client.write(`data: ${JSON.stringify(data)}\n\n`);
        } catch (err) {
            console.error("Gagal hantar SSE:", err);
        }
    });
}

app.get('/api/health', async (req, res) => {
    const db = getDb();
    let dbConnected = false;
    if (db) {
        try {
            await db.query('SELECT 1');
            dbConnected = true;
        } catch (e) {
            dbConnected = false;
        }
    }
    return res.status(200).json({
        status: 'ok',
        database: dbConnected ? 'PostgreSQL Connected' : 'Disconnected',
        message: 'API Backend Beroperasi!'
    });
});

app.get('/api/stats', async (req, res) => {
    try {
        const db = getDb();
        if (db) {
            const result = await db.query('SELECT COUNT(*)::int AS total FROM applications');
            return res.status(200).json({ totalPeserta: result.rows[0].total });
        }
        return res.status(200).json({ totalPeserta: memoryApplications.length });
    } catch (error) {
        return res.status(200).json({ totalPeserta: memoryApplications.length });
    }
});

app.post('/api/register', async function(req, res) {
    try {
        const db = getDb();
        if (!db) {
            return res.status(500).json({ error: 'Tetapan DATABASE_URL belum lengkap.' });
        }

        const { nama, ic, email, password, role, adminKey } = req.body || {};

        if (!nama || !ic || !email) {
            return res.status(400).json({ error: 'Sila lengkapkan nama, No. MyKad, dan e-mel!' });
        }

        const userRole = role === 'admin' ? 'admin' : 'user';

        if (userRole === 'admin') {
            const VALID_ADMIN_KEY = process.env.ADMIN_SECRET_KEY || 'Admin1234';
            if (!adminKey || adminKey.trim() !== VALID_ADMIN_KEY) {
                return res.status(403).json({ error: 'Kunci Rahsia Admin tidak sah! Sila semak semula.' });
            }
        } else {
            if (!password) {
                return res.status(400).json({ error: 'Sila masukkan kata laluan!' });
            }
        }

        const icString = String(ic).trim();
        const emailString = String(email).trim().toLowerCase();

        const existingRes = await db.query(
            'SELECT id, email, ic FROM users WHERE LOWER(email) = $1 OR ic = $2 LIMIT 1',
            [emailString, icString]
        );

        if (existingRes.rows.length > 0) {
            return res.status(400).json({ error: 'E-mel atau No. MyKad telah berdaftar!' });
        }

        const hashedPassword = (userRole === 'admin')
            ? 'ADMIN_NO_PASS'
            : await bcrypt.hash(password, 10);

        await db.query(
            'INSERT INTO users (nama, ic, email, password, role) VALUES ($1, $2, $3, $4, $5)',
            [nama.trim(), icString, emailString, hashedPassword, userRole]
        );

        return res.status(201).json({ message: 'Pendaftaran berjaya! Anda boleh log masuk sekarang.' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server Backend: ' + (error.message || 'Ralat tidak diketahui') });
    }
});

app.post('/api/login', async function(req, res) {
    try {
        const db = getDb();
        if (!db) {
            return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });
        }

        const { role, emailOrIc, password, secretKey } = req.body || {};
        if (!emailOrIc) {
            return res.status(400).json({ error: 'Sila masukkan E-mel atau No. MyKad!' });
        }

        const userRole = role === 'admin' ? 'admin' : 'user';
        const inputSearch = String(emailOrIc).trim().toLowerCase();

        const userRes = await db.query(
            'SELECT * FROM users WHERE LOWER(email) = $1 OR LOWER(ic) = $1 LIMIT 1',
            [inputSearch]
        );

        const user = userRes.rows[0];
        if (!user) {
            return res.status(400).json({ error: 'Pengguna tidak dijumpai.' });
        }

        if (userRole === 'admin') {
            if (user.role !== 'admin') {
                return res.status(403).json({ error: 'Akaun ini bukan akaun Admin!' });
            }

            const VALID_ADMIN_KEY = process.env.ADMIN_SECRET_KEY || 'Admin1234';
            if (!secretKey || secretKey.trim() !== VALID_ADMIN_KEY) {
                return res.status(400).json({ error: 'Kunci Rahsia Admin (Secret Key) tidak sah!' });
            }
        } else {
            if (!password) {
                return res.status(400).json({ error: 'Sila masukkan kata laluan!' });
            }

            let isMatch = await bcrypt.compare(password, user.password);

            if (!isMatch && typeof user.password === 'string' && user.password.length > 0) {
                const normalizedBcryptHash = user.password.startsWith('$2y$')
                    ? '$2a$' + user.password.slice(4)
                    : user.password;

                if (normalizedBcryptHash !== user.password) {
                    isMatch = await bcrypt.compare(password, normalizedBcryptHash);
                }

                if (isMatch) {
                    const upgradedHash = await bcrypt.hash(password, 10);
                    await db.query('UPDATE users SET password = $1 WHERE id = $2', [upgradedHash, user.id]);
                }
            }

            if (!isMatch) {
                return res.status(400).json({ error: 'E-mel / No. MyKad atau kata laluan tidak sah!' });
            }
        }

        const { password: _, gambar: __, ...safeUser } = user;
        safeUser.role = user.role || 'user';

        return res.status(200).json({
            message: 'Log masuk berjaya!',
            user: safeUser
        });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server Backend: ' + (error.message || 'Ralat tidak diketahui') });
    }
});

app.post('/api/forgot-password', async (req, res) => {
    try {
        const db = getDb();
        if (!db) {
            return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });
        }

        const { email } = req.body || {};
        if (!email || !String(email).trim()) {
            return res.status(400).json({ error: 'Sila masukkan alamat e-mel!' });
        }

        const cleanEmail = String(email).trim().toLowerCase();
        const userRes = await db.query(
            'SELECT id, nama, email, role FROM users WHERE LOWER(email) = $1 LIMIT 1',
            [cleanEmail]
        );
        const user = userRes.rows[0];

        if (!user) {
            return res.status(200).json({
                message: 'Jika e-mel berdaftar, pautan tetapan semula kata laluan telah dihantar.'
            });
        }

        if (user.role === 'admin') {
            return res.status(400).json({
                error: 'Akaun Admin menggunakan Kunci Rahsia Admin dan tidak menetapkan semula kata laluan melalui e-mel.'
            });
        }

        if (!process.env.BREVO_API_KEY || !process.env.SENDER_EMAIL) {
            return res.status(500).json({
                error: 'Tetapan BREVO_API_KEY atau SENDER_EMAIL belum lengkap di pelayan.'
            });
        }

        const token = crypto.randomBytes(32).toString('hex');
        const expiry = new Date(Date.now() + 60 * 60 * 1000);

        await db.query(
            'UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3',
            [token, expiry, user.id]
        );

        const resetLink = `${getAppBaseUrl(req)}/reset_password.html?token=${encodeURIComponent(token)}`;
        const htmlContent = `
            <div style="font-family: Arial, sans-serif; padding: 20px; line-height: 1.6;">
                <h2>Portal Kursus MOSTI - Tetapan Semula Kata Laluan</h2>
                <p>Salam Sejahtera <strong>${user.nama || 'Pengguna'}</strong>,</p>
                <p>Kami menerima permintaan untuk menetapkan semula kata laluan akaun anda. Klik pautan di bawah (sah selama 1 jam):</p>
                <p><a href="${resetLink}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#fff;text-decoration:none;border-radius:4px;">Tetapkan Kata Laluan Baharu</a></p>
                <p>Atau salin pautan ini ke pelayar:<br>${resetLink}</p>
                <p>Jika anda tidak membuat permintaan ini, abaikan e-mel ini.</p>
            </div>
        `;

        const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'accept': 'application/json',
                'api-key': process.env.BREVO_API_KEY,
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                sender: { name: 'Portal MOSTI', email: process.env.SENDER_EMAIL },
                to: [{ email: user.email, name: user.nama || 'Pengguna' }],
                subject: 'Tetapan Semula Kata Laluan - Portal Kursus MOSTI',
                htmlContent
            })
        });

        const brevoData = await brevoRes.text();
        if (!brevoRes.ok) {
            console.error(`Brevo Forgot-Password Failed (${brevoRes.status}):`, brevoData);
            return res.status(502).json({ error: 'Gagal menghantar e-mel melalui Brevo.' });
        }

        console.log(`Brevo Forgot-Password Sent (${brevoRes.status}):`, brevoData);
        return res.status(200).json({
            message: 'Pautan tetapan semula kata laluan telah dihantar ke e-mel anda!'
        });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.post('/api/reset-password', async (req, res) => {
    try {
        const db = getDb();
        if (!db) {
            return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });
        }

        const { token, newPassword } = req.body || {};
        if (!token || !newPassword) {
            return res.status(400).json({ error: 'Token dan kata laluan baharu diperlukan!' });
        }

        if (String(newPassword).length < 6) {
            return res.status(400).json({ error: 'Kata laluan baharu mesti sekurang-kurangnya 6 aksara.' });
        }

        const userRes = await db.query(
            'SELECT id, reset_token_expiry FROM users WHERE reset_token = $1 LIMIT 1',
            [String(token).trim()]
        );
        const user = userRes.rows[0];

        if (!user) {
            return res.status(400).json({ error: 'Token tidak sah atau telah digunakan.' });
        }

        if (user.reset_token_expiry && new Date(user.reset_token_expiry) < new Date()) {
            return res.status(400).json({ error: 'Pautan tetapan semula kata laluan telah tamat tempoh.' });
        }

        const hashedPassword = await bcrypt.hash(String(newPassword), 10);

        await db.query(
            'UPDATE users SET password = $1, reset_token = NULL, reset_token_expiry = NULL WHERE id = $2',
            [hashedPassword, user.id]
        );

        return res.status(200).json({ message: 'Kata laluan berjaya dikemas kini! Sila log masuk.' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

// =========================================================================
// 4. API PENGURUSAN KURSUS
// =========================================================================
app.get('/api/kursus', async (req, res) => {
    try {
        const isFastMode = req.query.mode === 'fast';
        const hasCacheBuster = Boolean(req.query.t);
        const now = Date.now();

        if (isFastMode && !hasCacheBuster && cachedCoursesLight && (now - cachedCoursesTimestamp) < COURSES_CACHE_TTL) {
            res.setHeader('Cache-Control', 'public, max-age=60');
            return res.status(200).json(cachedCoursesLight);
        }

        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        await ensureCourseColumns(db);

        if (isFastMode) {
            try {
                const result = await db.query(
                    'SELECT id, tajuk, tarikh, tarikh_tutup, tarikh_akhir_permohonan, tempat, penerangan, bidang, masa, masa_pendaftaran, rujukan_nombor, rujukan_kami, jadual_program, created_at FROM courses ORDER BY created_at DESC'
                );
                const lightList = result.rows.map(item => {
                    const refNo = (item.rujukan_nombor && String(item.rujukan_nombor).trim()) || String(item.id);
                    return {
                        ...item,
                        rujukan_nombor: refNo,
                        rujukan_kami: (item.rujukan_kami && String(item.rujukan_kami).trim()) || `MOSTI.500-8/2/1 JLD (${refNo})`,
                        has_image: true
                    };
                });
                cachedCoursesLight = lightList;
                cachedCoursesTimestamp = now;

                if (hasCacheBuster) {
                    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
                } else {
                    res.setHeader('Cache-Control', 'public, max-age=60');
                }
                return res.status(200).json(lightList);
            } catch (err) {
                const fallbackRes = await db.query('SELECT * FROM courses ORDER BY created_at DESC');
                const stripped = fallbackRes.rows.map(c => {
                    if (c.gambar_url) cachedCoursesImages[c.id] = c.gambar_url;
                    const refNo = (c.rujukan_nombor && String(c.rujukan_nombor).trim()) || String(c.id);
                    const { gambar_url, objektif, ...rest } = c;
                    return {
                        ...rest,
                        rujukan_nombor: refNo,
                        rujukan_kami: (c.rujukan_kami && String(c.rujukan_kami).trim()) || `MOSTI.500-8/2/1 JLD (${refNo})`,
                        has_image: Boolean(gambar_url)
                    };
                });
                cachedCoursesLight = stripped;
                cachedCoursesTimestamp = now;
                return res.status(200).json(stripped);
            }
        }

        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        const result = await db.query('SELECT * FROM courses ORDER BY created_at DESC');
        const normalizedRows = (result.rows || []).map(c => {
            const refNo = (c.rujukan_nombor && String(c.rujukan_nombor).trim()) || String(c.id);
            return {
                ...c,
                rujukan_nombor: refNo,
                rujukan_kami: (c.rujukan_kami && String(c.rujukan_kami).trim()) || `MOSTI.500-8/2/1 JLD (${refNo})`
            };
        });
        return res.status(200).json(normalizedRows);
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/api/kursus/:id/gambar', async (req, res) => {
    try {
        const { id } = req.params;

        if (cachedCoursesImages[id]) {
            res.setHeader('Cache-Control', 'public, max-age=3600');
            return res.status(200).json({ gambar_url: cachedCoursesImages[id] });
        }

        const db = getDb();
        if (!db) return res.status(200).json({ gambar_url: 'logo.png' });

        const result = await db.query('SELECT gambar_url FROM courses WHERE id = $1 LIMIT 1', [id]);
        const row = result.rows[0];

        const imgUrl = (row && row.gambar_url) ? row.gambar_url : 'logo.png';
        cachedCoursesImages[id] = imgUrl;

        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.status(200).json({ gambar_url: imgUrl });
    } catch (error) {
        return res.status(200).json({ gambar_url: 'logo.png' });
    }
});

app.post('/api/kursus', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        await ensureCourseColumns(db);

        const { tajuk, tarikh, tarikh_tutup, tarikh_akhir_permohonan, tempat, rujukan_nombor, rujukan_kami, penerangan, gambar_url, bidang, masa, masa_pendaftaran, objektif, penyelaras_nama, penyelaras_emel, penyelaras_telefon, jadual_program } = req.body || {};
        if (!tajuk || !tarikh || !tempat || !penerangan) {
            return res.status(400).json({ error: 'Sila lengkapkan semua medan wajib!' });
        }

        let cleanRefNo = rujukan_nombor !== undefined && rujukan_nombor !== null ? String(rujukan_nombor).trim() : '';
        if (!cleanRefNo && rujukan_kami) {
            const match = String(rujukan_kami).match(/\(([^)]+)\)/);
            if (match && match[1].trim()) cleanRefNo = match[1].trim();
        }

        const cleanMasaPendaftaran = (masa_pendaftaran !== undefined && masa_pendaftaran !== null && String(masa_pendaftaran).trim() !== '')
            ? String(masa_pendaftaran).trim()
            : (masa ? String(masa).trim() : '');

        const rawData = {
            tajuk,
            tarikh,
            tarikh_tutup: tarikh_tutup || null,
            tarikh_akhir_permohonan: tarikh_akhir_permohonan || null,
            tempat,
            rujukan_nombor: cleanRefNo || null,
            rujukan_kami: cleanRefNo ? `MOSTI.500-8/2/1 JLD (${cleanRefNo})` : null,
            penerangan,
            gambar_url,
            bidang,
            masa,
            masa_pendaftaran: cleanMasaPendaftaran,
            objektif,
            penyelaras_nama,
            penyelaras_emel,
            penyelaras_telefon,
            jadual_program: jadual_program ? JSON.stringify(jadual_program) : null
        };
        const safePayload = await filterExistingColumns(db, 'courses', rawData);

        const keys = Object.keys(safePayload);
        const values = Object.values(safePayload);
        const placeholders = keys.map((k, i) => k === 'jadual_program' ? `$${i + 1}::jsonb` : `$${i + 1}`).join(', ');

        const result = await db.query(
            `INSERT INTO courses (${keys.join(', ')}) VALUES (${placeholders}) RETURNING *`,
            values
        );

        const inserted = result.rows[0];
        if (inserted && !cleanRefNo) {
            const autoRefNo = String(inserted.id);
            const autoRefKami = `MOSTI.500-8/2/1 JLD (${autoRefNo})`;
            await db.query(
                `UPDATE courses SET rujukan_nombor = $1, rujukan_kami = $2 WHERE id = $3`,
                [autoRefNo, autoRefKami, inserted.id]
            );
            inserted.rujukan_nombor = autoRefNo;
            inserted.rujukan_kami = autoRefKami;
        }

        invalidateCoursesCache();
        broadcastEvent({ type: 'COURSE_UPDATED', courseId: inserted?.id });
        return res.status(201).json({ message: 'Kursus berjaya ditambah!', data: result.rows });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/kursus/:id', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        await ensureCourseColumns(db);

        const { id } = req.params;
        const { tajuk, tarikh, tarikh_tutup, tarikh_akhir_permohonan, tempat, rujukan_nombor, rujukan_kami, penerangan, gambar_url, bidang, masa, masa_pendaftaran, objektif, penyelaras_nama, penyelaras_emel, penyelaras_telefon, jadual_program } = req.body || {};

        let cleanRefNo = rujukan_nombor !== undefined && rujukan_nombor !== null ? String(rujukan_nombor).trim() : '';
        if (!cleanRefNo && rujukan_kami) {
            const match = String(rujukan_kami).match(/\(([^)]+)\)/);
            if (match && match[1].trim()) cleanRefNo = match[1].trim();
        }
        if (!cleanRefNo) {
            cleanRefNo = String(id).trim();
        }

        const finalRefKami = `MOSTI.500-8/2/1 JLD (${cleanRefNo})`;
        const cleanMasaPendaftaran = (masa_pendaftaran !== undefined && masa_pendaftaran !== null && String(masa_pendaftaran).trim() !== '')
            ? String(masa_pendaftaran).trim()
            : (masa ? String(masa).trim() : '');

        const rawData = {
            tajuk,
            tarikh,
            tarikh_tutup: tarikh_tutup || null,
            tarikh_akhir_permohonan: tarikh_akhir_permohonan || null,
            tempat,
            rujukan_nombor: cleanRefNo,
            rujukan_kami: finalRefKami,
            penerangan,
            gambar_url,
            bidang,
            masa,
            masa_pendaftaran: cleanMasaPendaftaran,
            objektif,
            penyelaras_nama,
            penyelaras_emel,
            penyelaras_telefon,
            jadual_program: jadual_program ? JSON.stringify(jadual_program) : null
        };
        const updateData = await filterExistingColumns(db, 'courses', rawData);

        const keys = Object.keys(updateData);
        const values = Object.values(updateData);
        const setClause = keys.map((k, i) => k === 'jadual_program' ? `${k} = $${i + 1}::jsonb` : `${k} = $${i + 1}`).join(', ');

        await db.query(
            `UPDATE courses SET ${setClause} WHERE id = $${keys.length + 1}`,
            [...values, id]
        );

        invalidateCoursesCache();
        broadcastEvent({ type: 'COURSE_UPDATED', courseId: id });
        return res.status(200).json({ message: 'Kursus berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.delete('/api/kursus/:id', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { id } = req.params;
        await db.query('DELETE FROM courses WHERE id = $1', [id]);

        invalidateCoursesCache();
        broadcastEvent({ type: 'COURSE_UPDATED', courseId: id });
        return res.status(200).json({ message: 'Kursus berjaya dipadam!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

// =========================================================================
// 4.1 API PENGURUSAN SOROTAN AKTIVITI
// =========================================================================
app.get('/api/sorotan', async (req, res) => {
    try {
        const db = getDb();
        if (db) {
            const result = await db.query('SELECT * FROM sorotan_aktiviti ORDER BY created_at DESC');
            const formatted = result.rows.map(item => ({
                id: item.id,
                kursusTajuk: item.kursus_tajuk,
                tarikh: item.tarikh,
                tempat: item.tempat,
                deskripsi: item.deskripsi,
                images: item.images || [],
                createdAt: item.created_at
            }));
            return res.status(200).json(formatted);
        }
        return res.status(200).json(memorySorotan);
    } catch (error) {
        return res.status(200).json(memorySorotan);
    }
});

app.post('/api/sorotan', async (req, res) => {
    try {
        const { id, kursusTajuk, tarikh, tempat, deskripsi, images } = req.body || {};

        if (!kursusTajuk || !deskripsi || !images || images.length === 0) {
            return res.status(400).json({ error: 'Sila lengkapkan kursus, penerangan, dan sekurang-kurangnya satu gambar!' });
        }

        const entryId = id || 'sorotan_' + Date.now();
        const memRecord = {
            id: entryId,
            kursusTajuk,
            tarikh: tarikh || '',
            tempat: tempat || '',
            deskripsi,
            images,
            createdAt: new Date().toISOString()
        };

        memorySorotan.unshift(memRecord);

        const db = getDb();
        if (db) {
            await db.query(
                'INSERT INTO sorotan_aktiviti (id, kursus_tajuk, tarikh, tempat, deskripsi, images) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
                [entryId, kursusTajuk, tarikh || '', tempat || '', deskripsi, JSON.stringify(images)]
            );
        }

        broadcastEvent({ type: 'SOROTAN_UPDATED' });
        return res.status(201).json({ message: 'Sorotan aktiviti berjaya disimpan!', data: memRecord });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/sorotan/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { kursusTajuk, tarikh, tempat, deskripsi, images } = req.body || {};

        const idx = memorySorotan.findIndex(item => item.id === id);
        if (idx !== -1) {
            memorySorotan[idx] = {
                ...memorySorotan[idx],
                kursusTajuk,
                tarikh: tarikh || '',
                tempat: tempat || '',
                deskripsi,
                images
            };
        }

        const db = getDb();
        if (db) {
            await db.query(
                `UPDATE sorotan_aktiviti 
                 SET kursus_tajuk = $1, tarikh = $2, tempat = $3, deskripsi = $4, images = $5::jsonb, updated_at = NOW() 
                 WHERE id = $6`,
                [kursusTajuk, tarikh || '', tempat || '', deskripsi, JSON.stringify(images), id]
            );
        }

        broadcastEvent({ type: 'SOROTAN_UPDATED' });
        return res.status(200).json({ message: 'Sorotan aktiviti berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.delete('/api/sorotan/:id', async (req, res) => {
    try {
        const { id } = req.params;
        memorySorotan = memorySorotan.filter(item => item.id !== id);

        const db = getDb();
        if (db) {
            await db.query('DELETE FROM sorotan_aktiviti WHERE id = $1', [id]);
        }

        broadcastEvent({ type: 'SOROTAN_UPDATED' });
        return res.status(200).json({ message: 'Sorotan aktiviti berjaya dipadam!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

// 5. API MOHON KURSUS
app.post('/api/mohon', async function(req, res) {
    try {
        const { nama, ic, email, emel_penyelia, jawatan, gred, jabatan, penyakit, pengangkutan, kursus } = req.body || {};

        if (!email || !ic) {
            return res.status(400).json({ error: 'Sila lengkapkan alamat e-mel dan No. MyKad!' });
        }

        const db = getDb();
        let matchedCourse = null;

        if (db && kursus) {
            await ensureCourseColumns(db);
            const courseRes = await db.query(
                'SELECT * FROM courses WHERE tajuk = $1 LIMIT 1',
                [kursus]
            );
            const courseInfo = courseRes.rows[0];
            matchedCourse = courseInfo || null;

            if (courseInfo) {
                const today = new Date();
                today.setHours(0, 0, 0, 0);

                const tutupStr = courseInfo.tarikh_akhir_permohonan || courseInfo.tarikh_tutup;
                if (tutupStr) {
                    const closingDate = parseDateBackend(tutupStr);
                    if (closingDate && today > closingDate) {
                        return res.status(403).json({ error: 'Permohonan sudah ditutup.' });
                    }
                }
                if (courseInfo.tarikh) {
                    const eventDate = parseDateBackend(courseInfo.tarikh);
                    if (eventDate && today > eventDate) {
                        return res.status(403).json({ error: 'Permohonan sudah ditutup.' });
                    }
                }
            }
        }

        const todayStr = new Date().toISOString().split('T')[0];

        const newRecord = {
            ic: String(ic).trim(),
            user_ic: String(ic).trim(),
            nama_pemohon: nama,
            nama: nama,
            email: email,
            emel_penyelia: emel_penyelia || '',
            kursus_id: matchedCourse ? matchedCourse.id : null,
            nama_kursus: kursus,
            kursus: kursus,
            tarikh: todayStr,
            jawatan: jawatan,
            gred: gred,
            jabatan: jabatan,
            penyakit: penyakit,
            pengangkutan: pengangkutan,
            kod_kursus: 'KSR-' + Math.floor(100 + Math.random() * 900),
            status: 'Dalam Proses',
            yuran_kursus: 'RM 0.00',
            created_at: new Date().toISOString()
        };

        memoryApplications.unshift({ id: Date.now().toString(), ...newRecord });

        if (db) {
            const safePayload = await filterExistingColumns(db, 'applications', newRecord);
            const keys = Object.keys(safePayload);
            const values = Object.values(safePayload);
            const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');

            await db.query(
                `INSERT INTO applications (${keys.join(', ')}) VALUES (${placeholders})`,
                values
            );
        }

        const GOOGLE_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbyV9pe3TYHqXAYqQwkNRG10n96p_oz1RoYNd27X1t_T3r5nZEvoWRtACmMbwcoc98qNEw/exec';
        try {
            fetch(GOOGLE_SCRIPT_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(req.body),
                redirect: 'follow'
            }).catch(e => console.error('Google Sheets Error:', e.message));
        } catch (gsError) {
            console.error('Google Sheets Fetch Error:', gsError.message);
        }

        if (process.env.BREVO_API_KEY && process.env.SENDER_EMAIL) {
            const htmlContent = `
                <div style="font-family: Arial, sans-serif; padding: 20px;">
                    <h2>Portal Kursus MOSTI</h2>
                    <p>Salam Sejahtera <strong>${nama || 'Pemohon'}</strong>,</p>
                    <p>Permohonan anda untuk kursus <strong>${kursus || '-'}</strong> telah diterima dan sedang diproses. Sekiranya tuan/puan terpilih, surat tawaran akan dikeluarkan dan dihantar melalui e-mel yang didaftarkan. Terima kasih kerana telah memohon kursus ini.</p>
                </div>
            `;

            try {
                const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
                    method: 'POST',
                    headers: {
                        'accept': 'application/json',
                        'api-key': process.env.BREVO_API_KEY,
                        'content-type': 'application/json'
                    },
                    body: JSON.stringify({
                        sender: { name: "Portal MOSTI", email: process.env.SENDER_EMAIL },
                        to: [{ email: email, name: nama || 'Pemohon' }],
                        subject: `Permohonan Anda Diterima: ${kursus}`,
                        htmlContent: htmlContent
                    })
                });

                const brevoData = await brevoRes.text();
                if (!brevoRes.ok) {
                    console.error(`Brevo Email Failed (${brevoRes.status}):`, brevoData);
                } else {
                    console.log(`Brevo Email Sent (${brevoRes.status}):`, brevoData);
                }
            } catch (e) {
                console.error('Brevo Email Fetch Error:', e.message);
            }
        } else {
            console.warn('BREVO_API_KEY atau SENDER_EMAIL tiada dalam environment variables.');
        }

        broadcastEvent({ type: 'APPLICATION_UPDATED' });

        return res.status(200).json({ status: 'success', message: 'Permohonan diterima dan rekod telah disimpan!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

// 6. API ADMIN: PENGURUSAN PERMOHONAN DARI PELBAGAI USER
app.get('/api/admin/applications', async (req, res) => {
    try {
        const db = getDb();
        if (db) {
            const result = await db.query('SELECT * FROM applications ORDER BY created_at DESC');
            if (result.rows && result.rows.length > 0) {
                return res.status(200).json(result.rows);
            }
        }
        return res.status(200).json(memoryApplications);
    } catch (error) {
        return res.status(200).json(memoryApplications);
    }
});

app.put('/api/admin/applications/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { status, ulasan_admin, ulasan, tarikh_lulus, accepted_at } = req.body || {};

        const isApproved = ['Berjaya', 'Lulus', 'Hadir'].includes(String(status || '').trim());
        const finalAcceptedAt = isApproved ? (accepted_at || new Date().toISOString()) : null;
        const finalTarikhLulus = isApproved
            ? (tarikh_lulus || new Date().toLocaleDateString('ms-MY', { day: 'numeric', month: 'long', year: 'numeric' }))
            : null;

        const memItem = memoryApplications.find(a => String(a.id) === String(id));
        if (memItem) {
            memItem.status = status;
            if (ulasan_admin !== undefined) memItem.ulasan_admin = ulasan_admin;
            if (ulasan !== undefined) memItem.ulasan = ulasan;
            memItem.tarikh_lulus = finalTarikhLulus;
            memItem.accepted_at = finalAcceptedAt;
        }

        const db = getDb();
        if (db) {
            await ensureCourseColumns(db);
            const rawUpdate = {
                status,
                ulasan_admin: ulasan_admin !== undefined ? ulasan_admin : ulasan,
                tarikh_lulus: finalTarikhLulus,
                accepted_at: finalAcceptedAt
            };
            const filteredUpdate = await filterExistingColumns(db, 'applications', rawUpdate);
            const keys = Object.keys(filteredUpdate);

            if (keys.length > 0) {
                const values = Object.values(filteredUpdate);
                const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
                await db.query(`UPDATE applications SET ${setClause} WHERE id::text = $${keys.length + 1}`, [...values, String(id)]);
            } else {
                await db.query('UPDATE applications SET status = $1 WHERE id::text = $2', [status, String(id)]);
            }
        }

        broadcastEvent({ type: 'APPLICATION_UPDATED', applicationId: id, status });
        return res.status(200).json({
            message: 'Status permohonan berjaya dikemas kini!',
            tarikh_lulus: finalTarikhLulus,
            accepted_at: finalAcceptedAt
        });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

app.delete('/api/admin/applications/:id', async (req, res) => {
    try {
        const { id } = req.params;
        memoryApplications = memoryApplications.filter(a => String(a.id) !== String(id));

        const db = getDb();
        if (db) {
            await db.query('DELETE FROM applications WHERE id::text = $1', [String(id)]);
        }

        broadcastEvent({ type: 'APPLICATION_UPDATED' });
        return res.status(200).json({ message: 'Permohonan berjaya dipadam!' });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

// =========================================================================
// 6.1 API ADMIN DASHBOARD: SIMPAN & DAPATKAN REKOD MODUL + KERTAS PERAKUAN
// =========================================================================
app.post('/api/admin/latihan-modul/:moduleName', async (req, res) => {
    try {
        const moduleName = sanitizeIdentifier(req.params.moduleName);
        const payload = req.body || {};

        memoryAdminModules[moduleName] = { ...payload, updated_at: new Date().toISOString() };

        const db = getDb();

        if (moduleName === 'kertas_perakuan') {
            const wfObj = payload.workflowObj || payload.workflow || { stage: 'draft' };
            const dbRecord = {
                rekod_id: payload.rekod_id || 'kp_default',
                admin_email: payload.adminEmail || '',
                admin_nama: payload.adminNama || '',
                tajuk: payload.tajuk || 'Kertas Perakuan Tanpa Tajuk',
                tarikh_ppk: payload.tarikh || '-',
                lokasi: payload.lokasi || '-',
                jumlah_kos: payload.jumlahKos || '0.00',
                status_workflow: payload.status_workflow || wfObj.stage || 'draft',
                rujukan: payload.rujukan || '',
                tarikh_atas: payload.tarikhAtas || '',
                rujukan2: payload.rujukan2 || '',
                tarikh_atas2: payload.tarikhAtas2 || '',
                bahagian_agensi: payload.bahagianAgensi || '',
                objektif_html: payload.objektifHtml || '',
                jumlah_peserta: payload.jumlahPeserta || '',
                tbody_kos_html: payload.tbodyKosHtml || '',
                penceramah_html: payload.penceramahHtml || '',
                sumber_peruntukan: payload.sumberPeruntukan || '',
                baki_peruntukan: payload.bakiPeruntukan || '',
                syor_html: payload.syorHtml || '',
                penyedia_html: payload.penyediaHtml || '',
                senarai_semak: JSON.stringify(payload.senaraiSemak || []),
                workflow: JSON.stringify(wfObj),
                modul_data: JSON.stringify(payload.modul_data || {}),
                masa_simpan: payload.masaSimpan || new Date().toLocaleString('ms-MY'),
                updated_at: new Date().toISOString()
            };

            const memIdx = memoryKertasPerakuanList.findIndex(x => x.rekod_id === dbRecord.rekod_id);
            if (memIdx >= 0) memoryKertasPerakuanList[memIdx] = dbRecord;
            else memoryKertasPerakuanList.unshift(dbRecord);

            if (db) {
                const keys = Object.keys(dbRecord);
                const values = Object.values(dbRecord);
                const placeholders = keys.map((k, i) => {
                    if (['senarai_semak', 'workflow', 'modul_data'].includes(k)) return `$${i + 1}::jsonb`;
                    return `$${i + 1}`;
                }).join(', ');
                const updateSet = keys
                    .filter(k => k !== 'rekod_id')
                    .map(k => `${k} = EXCLUDED.${k}`)
                    .join(', ');

                await db.query(
                    `INSERT INTO admin_kertas_perakuan (${keys.join(', ')}) VALUES (${placeholders})
                     ON CONFLICT (rekod_id) DO UPDATE SET ${updateSet}`,
                    values
                );
            }
        } else if (db) {
            const tableName = `admin_${moduleName}`;
            const safePayload = await filterExistingColumns(db, tableName, payload);
            const keys = Object.keys(safePayload);
            const values = Object.values(safePayload).map(v =>
                (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v
            );
            const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');

            await db.query(
                `INSERT INTO ${tableName} (${keys.join(', ')}) VALUES (${placeholders})`,
                values
            );
        }

        broadcastEvent({ type: 'ADMIN_MODULE_UPDATED', module: moduleName, rekod_id: payload.rekod_id });

        return res.status(200).json({
            status: 'success',
            message: `Data ${moduleName.replace(/_/g, ' ')} berjaya disimpan ke PostgreSQL!`
        });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/api/admin/kertas-perakuan/all', async (req, res) => {
    try {
        const db = getDb();
        if (db) {
            const result = await db.query('SELECT * FROM admin_kertas_perakuan ORDER BY updated_at DESC');
            return res.status(200).json(result.rows || []);
        }
        return res.status(200).json(memoryKertasPerakuanList);
    } catch (error) {
        return res.status(200).json(memoryKertasPerakuanList);
    }
});

app.delete('/api/admin/kertas-perakuan/:rekodId', async (req, res) => {
    try {
        const { rekodId } = req.params;
        const decodedId = decodeURIComponent(rekodId || '').trim();

        if (!decodedId) {
            return res.status(400).json({ error: 'rekodId diperlukan untuk memadam.' });
        }

        memoryKertasPerakuanList = memoryKertasPerakuanList.filter(
            x => String(x.rekod_id) !== decodedId && String(x.id) !== decodedId
        );

        const db = getDb();
        if (!db) {
            return res.status(500).json({ error: 'Sambungan pangkalan data PostgreSQL tidak tersedia.' });
        }

        const delRes = await db.query(
            `DELETE FROM admin_kertas_perakuan
             WHERE rekod_id = $1 OR id::text = $1`,
            [decodedId]
        );

        broadcastEvent({ type: 'ADMIN_MODULE_UPDATED', module: 'kertas_perakuan' });

        return res.status(200).json({
            message: 'Kertas Perakuan berjaya dipadam dari pangkalan data!',
            deletedCount: delRes.rowCount
        });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/api/admin/latihan-modul/:moduleName', async (req, res) => {
    try {
        const moduleName = sanitizeIdentifier(req.params.moduleName);
        const { rekod_id } = req.query;
        const db = getDb();

        if (db) {
            if (moduleName === 'kertas_perakuan') {
                const result = rekod_id
                    ? await db.query('SELECT * FROM admin_kertas_perakuan WHERE rekod_id = $1 OR id::text = $1 LIMIT 1', [rekod_id])
                    : await db.query('SELECT * FROM admin_kertas_perakuan ORDER BY updated_at DESC LIMIT 1');
                if (result.rows[0]) return res.status(200).json(result.rows[0]);
            } else {
                const result = await db.query(
                    `SELECT * FROM admin_${moduleName} ORDER BY created_at DESC LIMIT 1`
                );
                if (result.rows[0]) return res.status(200).json(result.rows[0]);
            }
        }

        return res.status(200).json(memoryAdminModules[moduleName] || {});
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

// 7. API PENGURUSAN DATA PROFIL, PERKHIDMATAN, KECEMASAN & PENDIDIKAN
app.get('/api/user/profile/:ic', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { ic } = req.params;
        if (!ic) return res.status(400).json({ error: 'No. MyKad diperlukan!' });

        const result = await db.query('SELECT * FROM users WHERE ic = $1 LIMIT 1', [String(ic).trim()]);
        const data = result.rows[0];

        if (!data) return res.status(404).json({ error: 'Profil tidak dijumpai.' });

        const { password: _, ...safeUser } = data;
        return res.status(200).json(safeUser);
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/user/profile', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { ic, gelaran, nama, emelRasmi, emelPeribadi, telPejabat, telBimbit, alamatRumah, alamat1, alamat2, alamat3, poskod, bandar, negeri, sejarahPenyakit, gambar } = req.body || {};
        if (!ic) return res.status(400).json({ error: 'No. MyKad diperlukan!' });

        const rawData = {
            gelaran,
            nama,
            email: emelRasmi,
            email_peribadi: emelPeribadi,
            tel_pejabat: telPejabat,
            tel_bimbit: telBimbit,
            alamat_rumah: alamatRumah,
            alamat_1: alamat1,
            alamat_2: alamat2,
            alamat_3: alamat3,
            poskod,
            bandar,
            negeri,
            sejarah_penyakit: sejarahPenyakit
        };
        if (gambar) rawData.gambar = gambar;

        const updateData = await filterExistingColumns(db, 'users', rawData);
        const keys = Object.keys(updateData);
        const values = Object.values(updateData);
        const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');

        await db.query(`UPDATE users SET ${setClause} WHERE ic = $${keys.length + 1}`, [...values, String(ic).trim()]);
        return res.status(200).json({ message: 'Profil berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/user/service', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { ic, jawatan, gelaranJawatan, gredSSM, gredSSPA, tarafJawatan, tarikhLantikan, kementerian, jabatan, bahagian, alamat1, alamat2, alamat3, poskod, bandar, negeri, penyeliaNama, penyeliaJawatan } = req.body || {};
        if (!ic) return res.status(400).json({ error: 'No. MyKad diperlukan!' });

        const rawData = {
            jawatan,
            gelaran_jawatan: gelaranJawatan,
            gred_ssm: gredSSM,
            gred_sspa: gredSSPA,
            taraf_jawatan: tarafJawatan,
            tarikh_lantikan: tarikhLantikan,
            kementerian,
            jabatan,
            bahagian,
            srv_alamat_1: alamat1,
            srv_alamat_2: alamat2,
            srv_alamat_3: alamat3,
            srv_poskod: poskod,
            srv_bandar: bandar,
            srv_negeri: negeri,
            penyelia_nama: penyeliaNama,
            penyelia_jawatan: penyeliaJawatan
        };

        const updateData = await filterExistingColumns(db, 'users', rawData);
        const keys = Object.keys(updateData);
        const values = Object.values(updateData);
        const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');

        await db.query(`UPDATE users SET ${setClause} WHERE ic = $${keys.length + 1}`, [...values, String(ic).trim()]);
        return res.status(200).json({ message: 'Maklumat perkhidmatan berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/user/emergency', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { ic, nama, hubungan, tel, waris_list } = req.body || {};
        if (!ic) return res.status(400).json({ error: 'No. MyKad diperlukan!' });

        const rawData = {
            kecemasan_nama: nama,
            kecemasan_hubungan: hubungan,
            kecemasan_tel: tel,
            waris_list: Array.isArray(waris_list) ? JSON.stringify(waris_list) : waris_list
        };
        const updateData = await filterExistingColumns(db, 'users', rawData);
        const keys = Object.keys(updateData);
        const values = Object.values(updateData);
        const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');

        await db.query(`UPDATE users SET ${setClause} WHERE ic = $${keys.length + 1}`, [...values, String(ic).trim()]);
        return res.status(200).json({ message: 'Maklumat perhubungan kecemasan berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/api/user/education/:ic', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { ic } = req.params;
        const result = await db.query(
            'SELECT * FROM user_education WHERE user_ic = $1 ORDER BY created_at DESC',
            [String(ic).trim()]
        );

        return res.status(200).json(result.rows || []);
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

app.post('/api/user/education', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { user_ic, taraf, bidang, institusi, tahun } = req.body || {};
        if (!user_ic || !taraf || !institusi) {
            return res.status(400).json({ error: 'Sila lengkapkan taraf pendidikan, bidang, dan institusi!' });
        }

        const rawData = { user_ic: String(user_ic).trim(), taraf, bidang, institusi, tahun };
        const safePayload = await filterExistingColumns(db, 'user_education', rawData);
        const keys = Object.keys(safePayload);
        const values = Object.values(safePayload);
        const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');

        const result = await db.query(
            `INSERT INTO user_education (${keys.join(', ')}) VALUES (${placeholders}) RETURNING *`,
            values
        );

        return res.status(201).json({ message: 'Rekod pendidikan berjaya ditambah!', data: result.rows });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.delete('/api/user/education/:id', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { id } = req.params;
        await db.query('DELETE FROM user_education WHERE id = $1', [id]);
        return res.status(200).json({ message: 'Rekod pendidikan berjaya dipadam!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

// 8. API SEJARAH PERMOHONAN USER
app.get('/api/user/applications/:ic', async (req, res) => {
    try {
        const { ic } = req.params;
        const cleanIc = String(ic).trim();

        const db = getDb();
        let dbApps = [];

        if (db) {
            await ensureCourseColumns(db);
            try {
                const res1 = await db.query(
                    `SELECT a.*,
                            c.id AS matched_course_id,
                            COALESCE(NULLIF(TRIM(c.rujukan_nombor), ''), c.id::text) AS course_rujukan_nombor,
                            COALESCE(NULLIF(TRIM(c.rujukan_kami), ''), 'MOSTI.500-8/2/1 JLD (' || c.id::text || ')') AS course_rujukan_kami,
                            c.masa_pendaftaran AS course_masa_pendaftaran,
                            c.tarikh AS course_tarikh,
                            c.tempat AS course_tempat
                     FROM applications a
                     LEFT JOIN courses c
                       ON (a.kursus_id::text = c.id::text OR LOWER(TRIM(COALESCE(a.nama_kursus, a.kursus, ''))) = LOWER(TRIM(COALESCE(c.tajuk, ''))))
                     WHERE a.ic = $1
                     ORDER BY a.created_at DESC`,
                    [cleanIc]
                );
                dbApps = res1.rows || [];
            } catch (e) {
                try {
                    const fallback1 = await db.query('SELECT * FROM applications WHERE ic = $1 ORDER BY created_at DESC', [cleanIc]);
                    dbApps = fallback1.rows || [];
                } catch (err2) {}
            }

            try {
                const res2 = await db.query(
                    `SELECT a.*,
                            c.id AS matched_course_id,
                            COALESCE(NULLIF(TRIM(c.rujukan_nombor), ''), c.id::text) AS course_rujukan_nombor,
                            COALESCE(NULLIF(TRIM(c.rujukan_kami), ''), 'MOSTI.500-8/2/1 JLD (' || c.id::text || ')') AS course_rujukan_kami,
                            c.masa_pendaftaran AS course_masa_pendaftaran,
                            c.tarikh AS course_tarikh,
                            c.tempat AS course_tempat
                     FROM applications a
                     LEFT JOIN courses c
                       ON (a.kursus_id::text = c.id::text OR LOWER(TRIM(COALESCE(a.nama_kursus, a.kursus, ''))) = LOWER(TRIM(COALESCE(c.tajuk, ''))))
                     WHERE a.user_ic = $1
                     ORDER BY a.created_at DESC`,
                    [cleanIc]
                );
                if (res2.rows && res2.rows.length > 0) {
                    const existingIds = new Set(dbApps.map(a => a.id));
                    for (const row of res2.rows) {
                        if (!existingIds.has(row.id)) dbApps.push(row);
                    }
                }
            } catch (e) {
                try {
                    const fallback2 = await db.query('SELECT * FROM applications WHERE user_ic = $1 ORDER BY created_at DESC', [cleanIc]);
                    if (fallback2.rows && fallback2.rows.length > 0) {
                        const existingIds = new Set(dbApps.map(a => a.id));
                        for (const row of fallback2.rows) {
                            if (!existingIds.has(row.id)) dbApps.push(row);
                        }
                    }
                } catch (err2) {}
            }
        }

        const memApps = memoryApplications.filter(a => a.ic === cleanIc || a.user_ic === cleanIc);
        const combined = [...dbApps, ...memApps];

        return res.status(200).json(combined);
    } catch (error) {
        const cleanIc = String(req.params.ic).trim();
        const memApps = memoryApplications.filter(a => a.ic === cleanIc || a.user_ic === cleanIc);
        return res.status(200).json(memApps);
    }
});

// 9. API TUKAR KATA LALUAN
app.put('/api/user/change-password', async (req, res) => {
    try {
        const db = getDb();
        if (!db) return res.status(500).json({ error: 'Tetapan DATABASE_URL tidak dijumpai.' });

        const { ic, currentPassword, newPassword } = req.body || {};
        if (!ic || !currentPassword || !newPassword) {
            return res.status(400).json({ error: 'Sila lengkapkan semua medan kata laluan!' });
        }

        const userRes = await db.query('SELECT * FROM users WHERE ic = $1 LIMIT 1', [String(ic).trim()]);
        const user = userRes.rows[0];
        if (!user) return res.status(404).json({ error: 'Pengguna tidak dijumpai.' });

        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) return res.status(400).json({ error: 'Kata laluan semasa tidak sah!' });

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await db.query('UPDATE users SET password = $1 WHERE id = $2', [hashedPassword, user.id]);

        return res.status(200).json({ message: 'Kata laluan berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server berjalan pada port ${PORT}`);
});