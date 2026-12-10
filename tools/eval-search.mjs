import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const root = new URL('../', import.meta.url);
const requireApi = createRequire(new URL('apps/api/package.json', root));
const env = Object.fromEntries((await readFile(new URL('apps/api/.env', root), 'utf8')).split(/\r?\n/)
  .filter((line) => /^[A-Z_]+=/.test(line)).map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1).replace(/^"|"$/g, '')];
  }));
process.env.DATABASE_URL ??= env.DATABASE_URL;
const baseUrl = process.env.EVAL_API_URL ?? `http://127.0.0.1:${env.PORT || 3000}`;
const origin = env.WEB_ORIGIN || 'http://127.0.0.1:5173';
const keep = process.argv.includes('--keep');
const { PrismaClient } = requireApi('@prisma/client');
const argon2 = requireApi('argon2');
const db = new PrismaClient();

const CORPUS = {
  dien: ['hoa-don-dien-t10.txt', 'HÓA ĐƠN TIỀN ĐIỆN tháng 10/2026. Khách hàng: Nguyễn Văn An, mã khách hàng PD01004512. Điện năng tiêu thụ 312 kWh. Tổng tiền thanh toán: 734.500 VNĐ. Hạn thanh toán 20/11/2026. Công ty Điện lực Hoàn Kiếm.'],
  nuoc: ['hoa-don-nuoc.txt', 'Phiếu báo tiền nước kỳ tháng 10/2026. Chỉ số cũ 1203, chỉ số mới 1221, khối lượng tiêu thụ 18 m3. Số tiền phải trả 156.000 đồng. Công ty Nước sạch Hà Nội. Vui lòng thanh toán trước ngày 15/11/2026.'],
  mang: ['cuoc-internet.txt', 'Thông báo cước dịch vụ Internet cáp quang FPT tháng 11. Gói Giga 150 Mbps. Cước thuê bao 220.000 đồng, đã bao gồm VAT. Thanh toán qua ví điện tử hoặc tại quầy giao dịch.'],
  thue: ['hop-dong-thue-nha.txt', 'HỢP ĐỒNG THUÊ NHÀ. Bên cho thuê: bà Trần Thị Mai. Bên thuê: Nguyễn Văn An. Căn hộ số 12, ngõ 45 Phố Huế. Giá thuê 8.000.000 đồng mỗi tháng, trả vào ngày 5 hằng tháng. Tiền đặt cọc 16.000.000 đồng, hoàn trả trong 15 ngày sau khi bàn giao. Thời hạn hợp đồng 12 tháng từ 01/01/2027 đến 31/12/2027. Bên nào muốn chấm dứt phải báo trước 30 ngày.'],
  laptop: ['bao-hanh-laptop.txt', 'PHIẾU BẢO HÀNH. Sản phẩm: Máy tính xách tay Dell Inspiron 14, số serial 7HX2K93. Ngày mua 12/03/2026 tại cửa hàng Phong Vũ. Thời hạn bảo hành 24 tháng. Bảo hành không áp dụng với hư hỏng do rơi vỡ hoặc vào nước.'],
  tulanh: ['bao-hanh-tu-lanh.txt', 'Hóa đơn mua hàng Điện Máy Xanh: Tủ lạnh Samsung Inverter 380 lít, giá 11.490.000 đồng, mua ngày 02/08/2025. Sản phẩm được bảo hành chính hãng 2 năm, máy nén bảo hành 10 năm. Hotline bảo hành 1800 1234.'],
  xemay: ['bao-hiem-xe-may.txt', 'Giấy chứng nhận bảo hiểm bắt buộc trách nhiệm dân sự của chủ xe mô tô, xe máy. Biển kiểm soát 29B1-456.78. Thời hạn bảo hiểm từ 10/05/2026 đến 10/05/2027. Phí bảo hiểm 66.000 đồng. Công ty Bảo hiểm PVI.'],
  khambenh: ['ket-qua-kham-benh.txt', 'Phiếu kết quả khám bệnh. Bệnh viện Bạch Mai, khoa Nội tổng hợp. Chẩn đoán: viêm họng cấp. Bác sĩ dặn uống thuốc đủ 7 ngày, tái khám sau 2 tuần nếu còn sốt. Huyết áp 120/80.'],
  donthuoc: ['don-thuoc.txt', 'ĐƠN THUỐC. Amoxicillin 500mg ngày uống 2 lần, mỗi lần 1 viên sau ăn, trong 7 ngày. Paracetamol 500mg uống khi sốt trên 38,5 độ. Kiêng đồ lạnh.'],
  lichhoc: ['lich-hoc-tieng-anh.txt', 'Lịch học lớp tiếng Anh giao tiếp B1 tại trung tâm. Học vào tối thứ Ba và thứ Năm, từ 19h00 đến 20h30. Khai giảng ngày 06/01/2027, khóa học kéo dài 3 tháng. Giáo viên bản ngữ.'],
  hocphi: ['bien-lai-hoc-phi.txt', 'Biên lai thu học phí học kỳ 2 năm học 2026-2027. Sinh viên Nguyễn Văn An, mã số 20210001, Đại học Bách khoa Hà Nội. Số tiền đã nộp 14.500.000 đồng bằng chuyển khoản.'],
  laodong: ['hop-dong-lao-dong.txt', 'HỢP ĐỒNG LAO ĐỘNG xác định thời hạn 24 tháng. Người lao động làm việc tại vị trí kỹ sư phần mềm. Mức lương cơ bản 25.000.000 đồng/tháng, phụ cấp ăn trưa 730.000 đồng. Thời gian thử việc 2 tháng. Được nghỉ phép năm 12 ngày.'],
  ve: ['ve-may-bay.txt', 'Xác nhận đặt chỗ chuyến bay VN245 của Vietnam Airlines từ Hà Nội (HAN) đi Thành phố Hồ Chí Minh (SGN), khởi hành 07h30 ngày 24/12/2026. Hành khách Nguyễn Văn An, hạng phổ thông, hành lý ký gửi 23kg. Mã đặt chỗ K7PQ2M.'],
  tenmien: ['gia-han-ten-mien.txt', 'Thông báo: tên miền nguyenvanan.vn sẽ hết hạn vào ngày 15/01/2027. Vui lòng gia hạn trước ngày hết hạn để tránh gián đoạn website và email. Phí duy trì 1 năm là 450.000 đồng.'],
  dangkiem: ['dang-kiem-o-to.txt', 'Giấy chứng nhận kiểm định an toàn kỹ thuật và bảo vệ môi trường xe cơ giới. Xe ô tô con biển số 30G-123.45. Có hiệu lực đến hết ngày 20/06/2027. Trung tâm đăng kiểm 29-01V.'],
};

const QUERIES = [
  ['tiền điện', ['dien']],
  ['hoa don nuoc', ['nuoc']],
  ['PD01004512', ['dien']],
  ['đặt cọc', ['thue']],
  ['Dell Inspiron', ['laptop']],
  ['29B1', ['xemay']],
  ['Bạch Mai', ['khambenh']],
  ['VN245', ['ve']],
  ['học phí', ['hocphi']],
  ['đăng kiểm', ['dangkiem']],
  ['tiền thuê phòng hằng tháng', ['thue']],
  ['khoản tiền bảo đảm khi thuê căn hộ', ['thue']],
  ['mạng wifi trong nhà', ['mang']],
  ['máy tính hỏng có được sửa miễn phí không', ['laptop']],
  ['đồ điện lạnh còn hạn bảo hành', ['tulanh']],
  ['bảo hiểm xe', ['xemay']],
  ['bác sĩ dặn bao giờ đi khám lại', ['khambenh']],
  ['thuốc kháng sinh', ['donthuoc']],
  ['lớp ngoại ngữ buổi tối', ['lichhoc']],
  ['tiền đi học đại học', ['hocphi']],
  ['lương tháng bao nhiêu', ['laodong']],
  ['chuyến bay vào Sài Gòn', ['ve']],
  ['website sắp hết hạn', ['tenmien']],
  ['kiểm định ô tô', ['dangkiem']],
  ['giấy tờ bảo hành', ['laptop', 'tulanh']],
  ['hóa đơn tiện ích phải trả', ['dien', 'nuoc', 'mang']],
  ['việc cần gia hạn', ['tenmien', 'xemay', 'dangkiem']],
  ['nghỉ phép năm', ['laodong']],
  ['hop dogn thue nha', ['thue'], 'typo'],
  ['bao hanh laptpo', ['laptop'], 'typo'],
  ['hoa don tien dein', ['dien'], 'typo'],
  ['cuoc internt', ['mang'], 'typo'],
  ['Vietnam Airlnes', ['ve'], 'typo'],
  ['sức khỏe gia đình', ['khambenh', 'donthuoc'], 'folder'],
  ['xe cộ', ['xemay', 'dangkiem'], 'folder'],
];

const FOLDERS = { 'Sức khỏe gia đình': ['khambenh', 'donthuoc'], 'Xe cộ': ['xemay', 'dangkiem'] };

async function request(path, { method = 'GET', token, body, form } = {}) {
  const headers = { origin };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  return { status: response.status, body: text && (response.headers.get('content-type') ?? '').includes('json') ? JSON.parse(text) : null };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

async function signIn(email, password) {
  const login = await request('/api/auth/login', { method: 'POST', body: { email, password } });
  if (login.status !== 200) throw new Error(`Đăng nhập thất bại (${login.status}). API dev có đang chạy ở ${baseUrl}?`);
  return login.body.accessToken;
}

async function accountFor(email) {
  const password = `Eval-${randomUUID()}`;
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  const user = await db.user.upsert({ where: { email }, create: { email, passwordHash, emailVerifiedAt: new Date() }, update: { passwordHash } });
  return { user, session: () => signIn(email, password) };
}

async function main() {
  for (const old of await db.user.findMany({ where: { email: { startsWith: 'eval-search-', endsWith: '@example.test' } }, select: { email: true } })) {
    const leftover = await accountFor(old.email);
    console.log(`Dọn tài khoản đánh giá cũ ${old.email}…`);
    await cleanup(leftover.session, leftover.user.id);
  }
  const { user, session } = await accountFor(`eval-search-${randomUUID().slice(0, 8)}@example.test`);
  let token = await session();
  const ids = {};
  try {
    for (const [key, [name, content]] of Object.entries(CORPUS)) {
      const form = new FormData();
      form.append('file', new Blob([content], { type: 'text/plain' }), name);
      const uploaded = await request('/api/documents', { method: 'POST', token, form });
      if (uploaded.status !== 201 && uploaded.status !== 200) throw new Error(`Tải ${name} thất bại (${uploaded.status}).`);
      ids[key] = uploaded.body.document.id;
    }
    for (const [name, keys] of Object.entries(FOLDERS)) {
      const created = await request('/api/folders', { method: 'POST', token, body: { name } });
      if (created.status !== 201 && created.status !== 200) throw new Error(`Tạo thư mục ${name} thất bại (${created.status}).`);
      for (const key of keys) {
        const moved = await request(`/api/documents/${ids[key]}`, { method: 'PATCH', token, body: { folderId: created.body.folder.id } });
        if (moved.status !== 200) throw new Error(`Chuyển ${key} vào ${name} thất bại (${moved.status}).`);
      }
    }
    const keyOf = Object.fromEntries(Object.entries(ids).map(([key, id]) => [id, key]));
    const started = Date.now();
    const timeoutMs = Number(process.env.EVAL_WAIT_MS ?? 30 * 60_000);
    for (;;) {
      const rows = await db.$queryRaw`SELECT count(DISTINCT "documentId")::int AS "count" FROM "ChunkEmbedding" WHERE "userId" = ${user.id}::uuid`;
      const ready = rows[0].count;
      process.stdout.write(`\rĐã có vector đoạn: ${ready}/${Object.keys(ids).length} tài liệu (${Math.round((Date.now() - started) / 1000)} s)   `);
      if (ready === Object.keys(ids).length) break;
      if (Date.now() - started > timeoutMs) throw new Error('Quá thời gian chờ worker tạo vector.');
      await wait(5_000);
    }
    process.stdout.write('\n');
    token = await session();

    const modes = ['keyword', 'hybrid'];
    const report = { createdAt: new Date().toISOString(), documents: Object.keys(ids).length, queries: QUERIES.length, modes: {}, groups: {}, perQuery: [] };
    for (const mode of modes) {
      const coldLatencies = [];
      const latencies = [];
      let recall5 = 0; let recall10 = 0; let mrr = 0; let hit1 = 0; let degraded = 0;
      const groups = {};
      for (const [query, expected, group = 'base'] of QUERIES) {
        const coldAt = performance.now();
        await request(`/api/search?${new URLSearchParams({ q: query, mode, limit: '10' })}`, { token });
        coldLatencies.push(performance.now() - coldAt);
        const at = performance.now();
        const response = await request(`/api/search?${new URLSearchParams({ q: query, mode, limit: '10' })}`, { token });
        latencies.push(performance.now() - at);
        if (response.status !== 200) throw new Error(`Tìm "${query}" lỗi ${response.status}.`);
        if (response.body.semanticDegraded) degraded += 1;
        const ranked = response.body.items.map((item) => keyOf[item.document.id] ?? '?');
        const within = (k) => expected.filter((key) => ranked.slice(0, k).includes(key)).length / expected.length;
        const first = ranked.findIndex((key) => expected.includes(key));
        recall5 += within(5); recall10 += within(10); mrr += first >= 0 ? 1 / (first + 1) : 0; hit1 += first === 0 ? 1 : 0;
        const bucket = groups[group] ??= { n: 0, recall5: 0, mrr: 0, hit1: 0 };
        bucket.n += 1; bucket.recall5 += within(5); bucket.mrr += first >= 0 ? 1 / (first + 1) : 0; bucket.hit1 += first === 0 ? 1 : 0;
        report.perQuery.push({ mode, group, query, expected, top5: ranked.slice(0, 5), firstRelevant: first >= 0 ? first + 1 : null, corrections: response.body.corrections ?? [] });
      }
      const n = QUERIES.length;
      report.modes[mode] = {
        recallAt5: +(recall5 / n).toFixed(3), recallAt10: +(recall10 / n).toFixed(3), mrr: +(mrr / n).toFixed(3), hitAt1: +(hit1 / n).toFixed(3),
        coldP50Ms: Math.round(percentile(coldLatencies, 50)), coldP95Ms: Math.round(percentile(coldLatencies, 95)),
        p50Ms: Math.round(percentile(latencies, 50)), p95Ms: Math.round(percentile(latencies, 95)), degraded,
      };
      for (const [group, bucket] of Object.entries(groups)) {
        report.groups[`${mode}/${group}`] = {
          queries: bucket.n, recallAt5: +(bucket.recall5 / bucket.n).toFixed(3), mrr: +(bucket.mrr / bucket.n).toFixed(3), hitAt1: +(bucket.hit1 / bucket.n).toFixed(3),
        };
      }
    }
    console.table(report.modes);
    console.table(report.groups);
    for (const row of report.perQuery.filter((item) => item.firstRelevant !== 1)) {
      console.log(`${row.mode} · "${row.query}" → hạng ${row.firstRelevant ?? 'không thấy'} (top: ${row.top5.join(', ')})`);
    }
    await mkdir(new URL('docs/eval/', root), { recursive: true });
    const file = new URL(`docs/eval/search-${report.createdAt.slice(0, 10)}.json`, root);
    await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Đã lưu kết quả: ${decodeURIComponent(file.pathname).replace(/^\/([A-Za-z]:)/, '$1')}`);
  } finally {
    if (!keep) await cleanup(session, user.id);
    await db.$disconnect();
  }
}

async function cleanup(session, userId) {
  const token = await session();
  const documents = await db.document.findMany({ where: { userId, deletedAt: null }, select: { id: true } });
  for (const { id } of documents) await request(`/api/documents/${id}`, { method: 'DELETE', token });
  const trash = await request('/api/trash', { token });
  for (const item of trash.body?.items ?? []) await request(`/api/trash/${item.id}`, { method: 'DELETE', token });
  const until = Date.now() + 120_000;
  while (Date.now() < until && await db.fileCopy.count({ where: { userId } })) await wait(2_000);
  const left = await db.fileCopy.count({ where: { userId } });
  if (left) console.warn(`Còn ${left} bản lưu chưa được worker xóa; tài khoản tạm ${userId} được giữ lại.`);
  else await db.user.delete({ where: { id: userId } });
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await db.$disconnect().catch(() => undefined);
  process.exitCode = 1;
});
