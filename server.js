const express = require('express');
const path = require('path');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const { createClient } = require('@supabase/supabase-js');

// Muat turun .env untuk pembangunan tempatan (Local)
if (process.env.NODE_ENV !== 'production') {
    require('dotenv').config();
}

const app = express();

// Middleware
app.use(cors());

// Tingkatkan had saiz request untuk menyokong gambar muat naik Base64 / Fail Dokumen
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Sajikan fail statik HTML/CSS/JS dari folder semasa dengan cache browser
app.use(express.static(path.join(__dirname), {
    maxAge: '1h',
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

// Array Simpanan Memori (Fallback jika Supabase tiada/gagal)
let memoryApplications = [];
let memoryAdminModules = {};
let memoryKertasPerakuanList = [];
let memorySorotan = [];

// =========================================================================
// CACHE MEMORI PELAYAN (TEKS & GAMBAR DIASINGKAN SUPAYA SANGAT PANTAS)
// =========================================================================
let cachedCoursesLight = null;      // Teks sahaja (< 10KB)
let cachedCoursesImages = {};       // Gambar Base64 mengikut ID
let cachedCoursesTimestamp = 0;
const COURSES_CACHE_TTL = 5 * 60 * 1000; // 5 minit

function invalidateCoursesCache() {
    cachedCoursesLight = null;
    cachedCoursesImages = {};
    cachedCoursesTimestamp = 0;
}

// =========================================================================
// SINGLETON SUPABASE CLIENT
// =========================================================================
let supabaseInstance = null;

function getSupabase() {
    if (supabaseInstance) return supabaseInstance;

    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_KEY;

    if (!supabaseUrl || !supabaseKey) {
        console.error("Supabase Error: SUPABASE_URL atau Key tidak ditemui dalam Environment Variables!");
        return null;
    }

    try {
        supabaseInstance = createClient(supabaseUrl, supabaseKey, {
            auth: {
                persistSession: false,
                autoRefreshToken: false,
                detectSessionInUrl: false
            }
        });
        return supabaseInstance;
    } catch (err) {
        console.error("Supabase Init Error:", err.message);
        return null;
    }
}

// Helper function untuk menapis lajur yang tidak wujud dengan selamat
async function filterExistingColumns(supabase, tableName, payload) {
    try {
        const { data, error } = await supabase.from(tableName).select('id').limit(1);
        if (error) return payload;

        const { data: sample } = await supabase.from(tableName).select('*').limit(1);
        if (!sample || sample.length === 0) return payload;

        const existingKeys = Object.keys(sample[0]);
        const filteredPayload = {};
        for (const key of Object.keys(payload)) {
            if (existingKeys.includes(key)) {
                filteredPayload[key] = payload[key];
            }
        }
        return filteredPayload;
    } catch (e) {
        console.warn("Ralat penapisan lajur:", e.message);
        return payload;
    }
}

// Helper parse tarikh di backend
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

// =========================================================================
// REALTIME SSE (SERVER-SENT EVENTS) BROADCASTER
// =========================================================================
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

// 1. ROUTE UJIAN HEALTH CHECK
app.get('/api/health', (req, res) => {
    return res.status(200).json({ status: 'ok', message: 'API Backend Beroperasi!' });
});

// 1.1 API STATISTIK UTAMA (JUMLAH PESERTA)
app.get('/api/stats', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (supabase) {
            const { count, error } = await supabase
                .from('applications')
                .select('*', { count: 'exact', head: true });

            if (!error && count !== null) {
                return res.status(200).json({ totalPeserta: count });
            }
        }
        return res.status(200).json({ totalPeserta: memoryApplications.length });
    } catch (error) {
        return res.status(200).json({ totalPeserta: memoryApplications.length });
    }
});

// 2. API REGISTER
app.post('/api/register', async function(req, res) {
    try {
        const supabase = getSupabase();
        if (!supabase) {
            return res.status(500).json({ error: 'Tetapan Supabase (URL/Key) belum lengkap.' });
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

        const { data: existingUser, error: selectError } = await supabase
            .from('users')
            .select('id, email, ic')
            .or(`email.eq.${emailString},ic.eq.${icString}`)
            .maybeSingle();

        if (selectError) {
            return res.status(500).json({ error: 'Ralat Supabase: ' + selectError.message });
        }

        if (existingUser) {
            return res.status(400).json({ error: 'E-mel atau No. MyKad telah berdaftar!' });
        }

        const hashedPassword = (userRole === 'admin') 
            ? 'ADMIN_NO_PASS' 
            : await bcrypt.hash(password, 10);

        const { error: insertError } = await supabase
            .from('users')
            .insert([{ 
                nama: nama.trim(), 
                ic: icString, 
                email: emailString, 
                password: hashedPassword,
                role: userRole
            }]);

        if (insertError) {
            return res.status(500).json({ error: 'Gagal mendaftar: ' + insertError.message });
        }

        return res.status(201).json({ message: 'Pendaftaran berjaya! Anda boleh log masuk sekarang.' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server Backend: ' + (error.message || 'Ralat tidak diketahui') });
    }
});

// 3. API LOGIN
app.post('/api/login', async function(req, res) {
    try {
        const supabase = getSupabase();
        if (!supabase) {
            return res.status(500).json({ error: 'Tetapan Supabase (URL/Key) tidak dijumpai.' });
        }

        const { role, emailOrIc, password, secretKey } = req.body || {};
        if (!emailOrIc) {
            return res.status(400).json({ error: 'Sila masukkan E-mel atau No. MyKad!' });
        }

        const userRole = role === 'admin' ? 'admin' : 'user';
        const inputSearch = String(emailOrIc).trim().toLowerCase();

        const { data: user, error: userError } = await supabase
            .from('users')
            .select('*')
            .or(`email.eq.${inputSearch},ic.eq.${inputSearch}`)
            .maybeSingle();

        if (userError) {
            return res.status(500).json({ error: 'Ralat Pangkalan Data Supabase: ' + userError.message });
        }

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

            const isMatch = await bcrypt.compare(password, user.password);
            if (!isMatch) {
                return res.status(400).json({ error: 'E-mel / No. MyKad atau kata laluan tidak sah!' });
            }
        }

        const { password: _, ...safeUser } = user;
        safeUser.role = user.role || 'user';

        return res.status(200).json({
            message: 'Log masuk berjaya!',
            user: safeUser
        });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server Backend: ' + (error.message || 'Ralat tidak diketahui') });
    }
});

// =========================================================================
// 4. API PENGURUSAN KURSUS (MODE PANTAS: ?mode=fast HANYA HANTAR TEKS SAHAJA)
// =========================================================================
app.get('/api/kursus', async (req, res) => {
    try {
        const isFastMode = req.query.mode === 'fast';
        const now = Date.now();

        // Jika mode pantas & cache sedia ada, terus balas < 5ms
        if (isFastMode && cachedCoursesLight && (now - cachedCoursesTimestamp) < COURSES_CACHE_TTL) {
            res.setHeader('Cache-Control', 'public, max-age=60');
            return res.status(200).json(cachedCoursesLight);
        }

        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        if (isFastMode) {
            // HANYA PILIH MEDAN TEKS (TANPA gambar_url BASE64 YANG BERAT!)
            const { data, error } = await supabase
                .from('courses')
                .select('id, tajuk, tarikh, tarikh_tutup, tempat, penerangan, bidang, masa, created_at')
                .order('created_at', { ascending: false });

            if (error) {
                // Fallback jika salah satu kolum tidak wujud
                const fallbackRes = await supabase.from('courses').select('*').order('created_at', { ascending: false });
                if (fallbackRes.error) return res.status(500).json({ error: fallbackRes.error.message });
                
                const stripped = (fallbackRes.data || []).map(c => {
                    if (c.gambar_url) cachedCoursesImages[c.id] = c.gambar_url;
                    const { gambar_url, objektif, ...rest } = c;
                    return { ...rest, has_image: Boolean(gambar_url) };
                });
                cachedCoursesLight = stripped;
                cachedCoursesTimestamp = now;
                return res.status(200).json(stripped);
            }

            const lightList = (data || []).map(item => ({ ...item, has_image: true }));
            cachedCoursesLight = lightList;
            cachedCoursesTimestamp = now;

            res.setHeader('Cache-Control', 'public, max-age=60');
            return res.status(200).json(lightList);
        }

        // Panggilan penuh biasa (untuk halaman maklumat lanjut / admin)
        const { data, error } = await supabase.from('courses').select('*').order('created_at', { ascending: false });
        if (error) return res.status(500).json({ error: error.message });

        return res.status(200).json(data || []);
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

// ENDPOINT KHUSUS UNTUK MUAT GAMBAR KURSUS SATU PERSATU SECARA ASYNC
app.get('/api/kursus/:id/gambar', async (req, res) => {
    try {
        const { id } = req.params;

        if (cachedCoursesImages[id]) {
            res.setHeader('Cache-Control', 'public, max-age=3600');
            return res.status(200).json({ gambar_url: cachedCoursesImages[id] });
        }

        const supabase = getSupabase();
        if (!supabase) return res.status(200).json({ gambar_url: 'logo.png' });

        const { data, error } = await supabase
            .from('courses')
            .select('gambar_url')
            .eq('id', id)
            .maybeSingle();

        const imgUrl = (!error && data && data.gambar_url) ? data.gambar_url : 'logo.png';
        cachedCoursesImages[id] = imgUrl;

        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.status(200).json({ gambar_url: imgUrl });
    } catch (error) {
        return res.status(200).json({ gambar_url: 'logo.png' });
    }
});

app.post('/api/kursus', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { tajuk, tarikh, tarikh_tutup, tempat, penerangan, gambar_url, bidang, masa, objektif, penyelaras_nama, penyelaras_emel, penyelaras_telefon } = req.body || {};
        if (!tajuk || !tarikh || !tempat || !penerangan) {
            return res.status(400).json({ error: 'Sila lengkapkan semua medan wajib!' });
        }

        const rawData = { tajuk, tarikh, tarikh_tutup: tarikh_tutup || null, tempat, penerangan, gambar_url, bidang, masa, objektif, penyelaras_nama, penyelaras_emel, penyelaras_telefon };
        const safePayload = await filterExistingColumns(supabase, 'courses', rawData);
        if (tarikh_tutup) safePayload.tarikh_tutup = tarikh_tutup;

        const { data, error } = await supabase.from('courses').insert([safePayload]);
        if (error) return res.status(500).json({ error: error.message });

        invalidateCoursesCache();
        broadcastEvent({ type: 'COURSE_UPDATED' });
        return res.status(201).json({ message: 'Kursus berjaya ditambah!', data });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/kursus/:id', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { id } = req.params;
        const { tajuk, tarikh, tarikh_tutup, tempat, penerangan, gambar_url, bidang, masa, objektif, penyelaras_nama, penyelaras_emel, penyelaras_telefon } = req.body || {};

        const rawData = { tajuk, tarikh, tarikh_tutup: tarikh_tutup || null, tempat, penerangan, gambar_url, bidang, masa, objektif, penyelaras_nama, penyelaras_emel, penyelaras_telefon };
        const updateData = await filterExistingColumns(supabase, 'courses', rawData);
        updateData.tarikh_tutup = tarikh_tutup || null;

        const { error } = await supabase.from('courses').update(updateData).eq('id', id);
        if (error) return res.status(500).json({ error: error.message });

        invalidateCoursesCache();
        broadcastEvent({ type: 'COURSE_UPDATED' });
        return res.status(200).json({ message: 'Kursus berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.delete('/api/kursus/:id', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { id } = req.params;
        const { error } = await supabase.from('courses').delete().eq('id', id);

        if (error) return res.status(500).json({ error: error.message });

        invalidateCoursesCache();
        broadcastEvent({ type: 'COURSE_UPDATED' });
        return res.status(200).json({ message: 'Kursus berjaya dipadam!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

// =========================================================================
// 4.1 API PENGURUSAN SOROTAN AKTIVITI (SUPABASE)
// =========================================================================
app.get('/api/sorotan', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (supabase) {
            const { data, error } = await supabase
                .from('sorotan_aktiviti')
                .select('*')
                .order('created_at', { ascending: false });

            if (!error && data) {
                const formatted = data.map(item => ({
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

        const supabase = getSupabase();
        if (supabase) {
            const { error } = await supabase
                .from('sorotan_aktiviti')
                .insert([{
                    id: entryId,
                    kursus_tajuk: kursusTajuk,
                    tarikh: tarikh || '',
                    tempat: tempat || '',
                    deskripsi: deskripsi,
                    images: images
                }]);

            if (error) {
                console.error('Supabase Sorotan Insert Error:', error.message);
                return res.status(500).json({ error: 'Gagal simpan ke database Supabase: ' + error.message });
            }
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

        const supabase = getSupabase();
        if (supabase) {
            const { error } = await supabase
                .from('sorotan_aktiviti')
                .update({
                    kursus_tajuk: kursusTajuk,
                    tarikh: tarikh || '',
                    tempat: tempat || '',
                    deskripsi: deskripsi,
                    images: images,
                    updated_at: new Date().toISOString()
                })
                .eq('id', id);

            if (error) {
                console.error('Supabase Sorotan Update Error:', error.message);
                return res.status(500).json({ error: 'Gagal kemas kini database Supabase: ' + error.message });
            }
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

        const supabase = getSupabase();
        if (supabase) {
            const { error } = await supabase
                .from('sorotan_aktiviti')
                .delete()
                .eq('id', id);

            if (error) {
                console.error('Supabase Sorotan Delete Error:', error.message);
                return res.status(500).json({ error: 'Gagal memadam rekod di Supabase: ' + error.message });
            }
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

        const supabase = getSupabase();

        if (supabase && kursus) {
            const { data: courseInfo } = await supabase
                .from('courses')
                .select('tarikh_tutup, tarikh')
                .eq('tajuk', kursus)
                .maybeSingle();

            if (courseInfo) {
                const today = new Date();
                today.setHours(0, 0, 0, 0);

                if (courseInfo.tarikh_tutup) {
                    const closingDate = parseDateBackend(courseInfo.tarikh_tutup);
                    if (closingDate && today >= closingDate) {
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

        if (supabase) {
            const safePayload = await filterExistingColumns(supabase, 'applications', newRecord);
            const { error: insertErr } = await supabase.from('applications').insert([safePayload]);
            
            if (insertErr) {
                console.error("Supabase Insert Error:", insertErr.message);
                return res.status(500).json({ error: 'Gagal menyimpan permohonan ke pangkalan data: ' + insertErr.message });
            }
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

            fetch('https://api.brevo.com/v3/smtp/email', {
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
            }).catch(e => console.error('Brevo Email Error:', e.message));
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
        const supabase = getSupabase();
        if (supabase) {
            const { data, error } = await supabase
                .from('applications')
                .select('*')
                .order('created_at', { ascending: false });

            if (!error && data && data.length > 0) {
                return res.status(200).json(data);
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
        const { status } = req.body || {};

        const memItem = memoryApplications.find(a => a.id === id);
        if (memItem) memItem.status = status;

        const supabase = getSupabase();
        if (supabase) {
            await supabase.from('applications').update({ status: status }).eq('id', id);
        }

        broadcastEvent({ type: 'APPLICATION_UPDATED' });
        return res.status(200).json({ message: 'Status permohonan berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

app.delete('/api/admin/applications/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        memoryApplications = memoryApplications.filter(a => a.id !== id);

        const supabase = getSupabase();
        if (supabase) {
            await supabase.from('applications').delete().eq('id', id);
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
        const { moduleName } = req.params;
        const payload = req.body || {};

        memoryAdminModules[moduleName] = { ...payload, updated_at: new Date().toISOString() };

        const supabase = getSupabase();

        if (moduleName === 'kertas_perakuan') {
            const dbRecord = {
                rekod_id: payload.rekod_id || 'kp_default',
                admin_email: payload.adminEmail || '',
                admin_nama: payload.adminNama || '',
                tajuk: payload.tajuk || 'Kertas Perakuan Tanpa Tajuk',
                tarikh_ppk: payload.tarikh || '-',
                lokasi: payload.lokasi || '-',
                jumlah_kos: payload.jumlahKos || '0.00',
                status_workflow: payload.status_workflow || 'draft',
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
                senarai_semak: payload.senaraiSemak || [],
                workflow: payload.workflowObj || {},
                modul_data: payload.modul_data || {},
                masa_simpan: payload.masaSimpan || new Date().toLocaleString('ms-MY'),
                updated_at: new Date().toISOString()
            };

            const memIdx = memoryKertasPerakuanList.findIndex(x => x.rekod_id === dbRecord.rekod_id);
            if (memIdx >= 0) memoryKertasPerakuanList[memIdx] = dbRecord;
            else memoryKertasPerakuanList.unshift(dbRecord);

            if (supabase) {
                const { error } = await supabase
                    .from('admin_kertas_perakuan')
                    .upsert([dbRecord], { onConflict: 'rekod_id' });

                if (error) {
                    console.error('Supabase Kertas Perakuan Upsert Error:', error.message);
                    return res.status(500).json({ error: 'Gagal simpan ke database Supabase: ' + error.message });
                }
            }
        } else if (supabase) {
            const tableName = `admin_${moduleName}`;
            const safePayload = await filterExistingColumns(supabase, tableName, payload);
            let { error: insertErr } = await supabase.from(tableName).insert([safePayload]);

            if (insertErr) {
                let updatedPayload = { ...safePayload };
                if (insertErr.message.includes("'fail_syarikat'")) delete updatedPayload.fail_syarikat;
                if (insertErr.message.includes("'updated_at'")) delete updatedPayload.updated_at;
                await supabase.from(tableName).insert([updatedPayload]);
            }
        }

        broadcastEvent({ type: 'ADMIN_MODULE_UPDATED', module: moduleName, rekod_id: payload.rekod_id });

        return res.status(200).json({ 
            status: 'success', 
            message: `Data ${moduleName.replace(/_/g, ' ')} berjaya disimpan ke Supabase!` 
        });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/api/admin/kertas-perakuan/all', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (supabase) {
            const { data, error } = await supabase
                .from('admin_kertas_perakuan')
                .select('*')
                .order('updated_at', { ascending: false });

            if (!error && data) {
                return res.status(200).json(data);
            }
        }
        return res.status(200).json(memoryKertasPerakuanList);
    } catch (error) {
        return res.status(200).json(memoryKertasPerakuanList);
    }
});

app.delete('/api/admin/kertas-perakuan/:rekodId', async (req, res) => {
    try {
        const { rekodId } = req.params;
        memoryKertasPerakuanList = memoryKertasPerakuanList.filter(x => x.rekod_id !== rekodId);

        const supabase = getSupabase();
        if (supabase) {
            const { error } = await supabase
                .from('admin_kertas_perakuan')
                .delete()
                .eq('rekod_id', rekodId);

            if (error) return res.status(500).json({ error: error.message });
        }
        broadcastEvent({ type: 'ADMIN_MODULE_UPDATED', module: 'kertas_perakuan' });
        return res.status(200).json({ message: 'Kertas Perakuan berjaya dipadam dari pangkalan data!' });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

app.get('/api/admin/latihan-modul/:moduleName', async (req, res) => {
    try {
        const { moduleName } = req.params;
        const { rekod_id } = req.query;
        const supabase = getSupabase();

        if (supabase) {
            if (moduleName === 'kertas_perakuan') {
                let query = supabase.from('admin_kertas_perakuan').select('*');
                if (rekod_id) {
                    query = query.eq('rekod_id', rekod_id);
                } else {
                    query = query.order('updated_at', { ascending: false }).limit(1);
                }
                const { data, error } = await query.maybeSingle();
                if (!error && data) return res.status(200).json(data);
            } else {
                const { data, error } = await supabase
                    .from(`admin_${moduleName}`)
                    .select('*')
                    .order('created_at', { ascending: false })
                    .limit(1)
                    .maybeSingle();

                if (!error && data) return res.status(200).json(data);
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
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { ic } = req.params;
        if (!ic) return res.status(400).json({ error: 'No. MyKad diperlukan!' });

        const { data, error } = await supabase
            .from('users')
            .select('*')
            .eq('ic', String(ic).trim())
            .maybeSingle();

        if (error) return res.status(500).json({ error: error.message });
        if (!data) return res.status(404).json({ error: 'Profil tidak dijumpai.' });

        const { password: _, ...safeUser } = data;
        return res.status(200).json(safeUser);
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/user/profile', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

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

        const updateData = await filterExistingColumns(supabase, 'users', rawData);

        const { error } = await supabase.from('users').update(updateData).eq('ic', String(ic).trim());
        if (error) return res.status(500).json({ error: error.message });
        return res.status(200).json({ message: 'Profil berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/user/service', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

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

        const updateData = await filterExistingColumns(supabase, 'users', rawData);

        const { error } = await supabase.from('users').update(updateData).eq('ic', String(ic).trim());
        if (error) return res.status(500).json({ error: error.message });
        return res.status(200).json({ message: 'Maklumat perkhidmatan berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.put('/api/user/emergency', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { ic, nama, hubungan, tel, waris_list } = req.body || {};
        if (!ic) return res.status(400).json({ error: 'No. MyKad diperlukan!' });

        const rawData = {
            kecemasan_nama: nama,
            kecemasan_hubungan: hubungan,
            kecemasan_tel: tel,
            waris_list: waris_list
        };
        const updateData = await filterExistingColumns(supabase, 'users', rawData);

        const { error } = await supabase.from('users').update(updateData).eq('ic', String(ic).trim());
        if (error) return res.status(500).json({ error: error.message });
        return res.status(200).json({ message: 'Maklumat perhubungan kecemasan berjaya dikemas kini!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/api/user/education/:ic', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { ic } = req.params;
        const { data, error } = await supabase
            .from('user_education')
            .select('*')
            .eq('user_ic', String(ic).trim())
            .order('created_at', { ascending: false });

        if (error) return res.status(200).json([]);
        return res.status(200).json(data || []);
    } catch (error) {
        return res.status(200).json([]);
    }
});

app.post('/api/user/education', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { ic, peringkat, institusi, bidang, tahun, keputusan } = req.body || {};
        if (!ic || !peringkat || !institusi) {
            return res.status(400).json({ error: 'Sila lengkapkan maklumat wajib!' });
        }

        const { data, error } = await supabase
            .from('user_education')
            .insert([{ user_ic: String(ic).trim(), peringkat, institusi, bidang, tahun, keputusan }]);

        if (error) return res.status(500).json({ error: error.message });
        return res.status(201).json({ message: 'Rekod pendidikan berjaya ditambah!', data });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.delete('/api/user/education/:id', async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Tetapan Supabase tidak dijumpai.' });

        const { id } = req.params;
        const { error } = await supabase.from('user_education').delete().eq('id', id);

        if (error) return res.status(500).json({ error: error.message });
        return res.status(200).json({ message: 'Rekod pendidikan berjaya dipadam!' });
    } catch (error) {
        return res.status(500).json({ error: 'Ralat Server: ' + error.message });
    }
});

app.get('/api/user/applications/:ic', async (req, res) => {
    try {
        const supabase = getSupabase();
        const { ic } = req.params;
        const cleanIc = String(ic).trim();

        if (supabase) {
            let { data, error } = await supabase
                .from('applications')
                .select('*')
                .or(`ic.eq.${cleanIc},user_ic.eq.${cleanIc}`)
                .order('created_at', { ascending: false });

            if (!error && data && data.length > 0) return res.status(200).json(data);
        }
        
        const userMemData = memoryApplications.filter(a => a.ic === cleanIc || a.user_ic === cleanIc);
        return res.status(200).json(userMemData);
    } catch (error) {
        return res.status(200).json([]);
    }
});

app.use('/api/*', (req, res) => {
    return res.status(404).json({ error: 'Route API tidak wujud.' });
});

if (!process.env.VERCEL) {
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, function() {
        console.log('Server berjalan di http://localhost:' + PORT);
    });
}

module.exports = app;