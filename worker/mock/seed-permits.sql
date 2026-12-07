-- LOCAL TEST DATA ONLY. Never run with --remote.
-- Fake permit records for the students in tds-schedule-mock.csv, written the way instructors type names
-- (middle initials, lower case), so the morning check's name matching gets exercised:
--   both sides:  Ava Nguyen (typed "Ava M. Nguyen"), Liam Carter, Sofia Ramirez ("sofia ramirez"), Noah Begay, Mia Thompson
--   front only:  Ethan Patel, Olivia Chen
--   back only:   Lucas Martinez
--   none:        Emma Wilson, Mason Lee, Isabella Garcia, Elijah Brown, Harper Davis, Logan Kim
-- There are no real photo files behind these rows, so "View front/back" says the photo is no longer on file.
-- Apply from worker/: npx wrangler d1 execute ksds-lessons --local --file mock/seed-permits.sql
INSERT OR IGNORE INTO students (id, name, name_key, created_at, created_by) VALUES
  ('a0000000000000000000000000000001', 'Ava M. Nguyen', 'ava m. nguyen', 1796000000000, 'mock-seed'),
  ('a0000000000000000000000000000002', 'Liam Carter', 'liam carter', 1796000000000, 'mock-seed'),
  ('a0000000000000000000000000000003', 'sofia ramirez', 'sofia ramirez', 1796000000000, 'mock-seed'),
  ('a0000000000000000000000000000004', 'Noah Begay', 'noah begay', 1796000000000, 'mock-seed'),
  ('a0000000000000000000000000000005', 'Mia Thompson', 'mia thompson', 1796000000000, 'mock-seed'),
  ('a0000000000000000000000000000006', 'Ethan Patel', 'ethan patel', 1796000000000, 'mock-seed'),
  ('a0000000000000000000000000000007', 'Olivia Chen', 'olivia chen', 1796000000000, 'mock-seed'),
  ('a0000000000000000000000000000008', 'Lucas Martinez', 'lucas martinez', 1796000000000, 'mock-seed');
INSERT OR IGNORE INTO permits (id, student_id, side, r2_key, bytes, uploaded_by, uploaded_at) VALUES
  ('b0000000000000000000000000000001', 'a0000000000000000000000000000001', 'front', 'mock/1f.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000002', 'a0000000000000000000000000000001', 'back', 'mock/1b.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000003', 'a0000000000000000000000000000002', 'front', 'mock/2f.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000004', 'a0000000000000000000000000000002', 'back', 'mock/2b.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000005', 'a0000000000000000000000000000003', 'front', 'mock/3f.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000006', 'a0000000000000000000000000000003', 'back', 'mock/3b.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000007', 'a0000000000000000000000000000004', 'front', 'mock/4f.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000008', 'a0000000000000000000000000000004', 'back', 'mock/4b.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000009', 'a0000000000000000000000000000005', 'front', 'mock/5f.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000010', 'a0000000000000000000000000000005', 'back', 'mock/5b.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000011', 'a0000000000000000000000000000006', 'front', 'mock/6f.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000012', 'a0000000000000000000000000000007', 'front', 'mock/7f.jpg', 0, 'mock-seed', 1796000000000),
  ('b0000000000000000000000000000013', 'a0000000000000000000000000000008', 'back', 'mock/8b.jpg', 0, 'mock-seed', 1796000000000);
