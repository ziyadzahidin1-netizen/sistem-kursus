import os
from dotenv import load_dotenv
import psycopg2
import requests

load_dotenv()

db_url = os.getenv("DATABASE_URL")
brevo_key = os.getenv("BREVO_API_KEY")
sender_email = os.getenv("SENDER_EMAIL")

# 1. Ambil rekod user id = 3 dari PostgreSQL
conn = psycopg2.connect(db_url)
cur = conn.cursor()
cur.execute("SELECT nama, email FROM public.users WHERE id = 3;")
row = cur.fetchone()
cur.close()
conn.close()

if not row:
    raise Exception("Rekod id = 3 tidak ditemui.")

nama, to_email = row

# 2. Hantar notifikasi melalui Brevo API
res = requests.post(
    "https://api.brevo.com/v3/smtp/email",
    headers={
        "accept": "application/json",
        "api-key": brevo_key,
        "content-type": "application/json",
    },
    json={
        "sender": {"name": "Sistem Kursus", "email": sender_email},
        "to": [{"email": to_email, "name": nama}],
        "subject": "Ujian Notifikasi Sistem Kursus",
        "htmlContent": f"<p>Hai <b>{nama}</b>, ini adalah ujian e-mel notifikasi.</p>",
    },
)

print("Status:", res.status_code)
print("Respons:", res.text)