CREATE OR REPLACE FUNCTION now_txt() RETURNS text AS $$ SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') $$ LANGUAGE sql STABLE;
CREATE OR REPLACE FUNCTION add_days(t text, n integer) RETURNS text AS $$ SELECT to_char(t::timestamp + make_interval(days => n), 'YYYY-MM-DD HH24:MI:SS') $$ LANGUAGE sql IMMUTABLE;

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('student','instructor','admin')),
  avatar TEXT, phone TEXT, status TEXT NOT NULL DEFAULT 'active', failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}', expires_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (
  id SERIAL PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name_ar TEXT NOT NULL, name_en TEXT NOT NULL, icon TEXT, color TEXT, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS instructors (
  id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, name TEXT NOT NULL, title TEXT, bio TEXT,
  avatar TEXT, is_demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS courses (
  id SERIAL PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, title_en TEXT,
  category_id INTEGER REFERENCES categories(id), instructor_id INTEGER REFERENCES instructors(id) ON DELETE SET NULL,
  price DOUBLE PRECISION NOT NULL DEFAULT 0, level TEXT NOT NULL DEFAULT 'beginner', short_desc TEXT, description TEXT,
  learn TEXT NOT NULL DEFAULT '[]', requirements TEXT NOT NULL DEFAULT '[]', cover TEXT, promo_video TEXT,
  duration_minutes INTEGER DEFAULT 0, in_subscription INTEGER NOT NULL DEFAULT 1, published INTEGER NOT NULL DEFAULT 1,
  pass_score INTEGER NOT NULL DEFAULT 70, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS modules (
  id SERIAL PRIMARY KEY, course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, title TEXT NOT NULL, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS lessons (
  id SERIAL PRIMARY KEY, module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, title TEXT NOT NULL, body TEXT,
  video_path TEXT, video_url TEXT, duration_sec INTEGER DEFAULT 0, is_preview INTEGER NOT NULL DEFAULT 0, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS attachments (
  id SERIAL PRIMARY KEY, course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, title TEXT NOT NULL,
  path TEXT NOT NULL, size INTEGER DEFAULT 0, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS enrollments (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, source TEXT NOT NULL DEFAULT 'purchase', order_id INTEGER,
  last_lesson_id INTEGER, completed_at TEXT, created_at TEXT NOT NULL DEFAULT now_txt(), UNIQUE(user_id, course_id));
CREATE TABLE IF NOT EXISTS lesson_progress (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  position DOUBLE PRECISION NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT now_txt(),
  PRIMARY KEY(user_id, lesson_id));
CREATE TABLE IF NOT EXISTS quiz_questions (
  id SERIAL PRIMARY KEY, course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, question TEXT NOT NULL,
  options TEXT NOT NULL, correct_index INTEGER NOT NULL, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS quiz_attempts (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, score INTEGER NOT NULL, passed INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS certificates (
  id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, student_name TEXT NOT NULL, course_title TEXT NOT NULL,
  instructor_name TEXT, issued_at TEXT NOT NULL DEFAULT now_txt(), revoked INTEGER NOT NULL DEFAULT 0, UNIQUE(user_id, course_id));
CREATE TABLE IF NOT EXISTS favorites (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT now_txt(), PRIMARY KEY(user_id, course_id));
CREATE TABLE IF NOT EXISTS reviews (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE, rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  comment TEXT, status TEXT NOT NULL DEFAULT 'visible', flagged INTEGER NOT NULL DEFAULT 0, flag_reason TEXT,
  created_at TEXT NOT NULL DEFAULT now_txt(), UNIQUE(user_id, course_id));
CREATE TABLE IF NOT EXISTS coupons (
  id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, type TEXT NOT NULL CHECK(type IN ('percent','fixed')),
  value DOUBLE PRECISION NOT NULL, max_uses INTEGER, used INTEGER NOT NULL DEFAULT 0, expires_at TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS plans (
  id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, name_en TEXT, price DOUBLE PRECISION NOT NULL,
  days INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY, number TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
  subtotal DOUBLE PRECISION NOT NULL, discount DOUBLE PRECISION NOT NULL DEFAULT 0, total DOUBLE PRECISION NOT NULL,
  vat DOUBLE PRECISION NOT NULL DEFAULT 0, coupon_code TEXT, status TEXT NOT NULL DEFAULT 'pending', gateway TEXT,
  payment_id TEXT, created_at TEXT NOT NULL DEFAULT now_txt(), paid_at TEXT);
CREATE TABLE IF NOT EXISTS order_items (
  id SERIAL PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK(item_type IN ('course','plan')), item_id INTEGER NOT NULL, title TEXT NOT NULL, price DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY, order_id INTEGER REFERENCES orders(id), gateway TEXT NOT NULL, gateway_id TEXT, event TEXT,
  status TEXT, amount DOUBLE PRECISION, raw TEXT, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS subscriptions (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, plan_id INTEGER NOT NULL REFERENCES plans(id),
  order_id INTEGER, status TEXT NOT NULL DEFAULT 'active', starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, cancelled_at TEXT,
  created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS announcements (
  id SERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT, link TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, subject TEXT, body TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT now_txt());
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS idx_courses_cat ON courses(category_id);
CREATE INDEX IF NOT EXISTS idx_lessons_course ON lessons(course_id);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_enroll_user ON enrollments(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
