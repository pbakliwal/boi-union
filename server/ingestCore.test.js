'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const XLSX = require('xlsx');
const { runIngest, parseUnionCsv, parseUnionWorkbook } = require('./ingestCore');

function makeRows(count = 500) {
  return Array.from({ length: count }, (_, i) => ({
    employee_id: String(100000 + i),
    name: `Member ${i}`,
    sex: i % 2 ? 'F' : 'M',
    branch: `Branch ${i % 87}`,
    district: 'Indore',
    scale: ['CK1', 'CK2', 'SS1', 'SS2'][i % 4],
    joined_on: '2020-01-01',
    mobile: `90000${String(i).padStart(5, '0')}`,
    amount: i % 10 === 0 ? 0 : i % 11 === 0 ? 80 : i % 4 < 2 ? 100 : 50,
    union: 'INDORE ZONE 1',
  }));
}

test('rejects duplicate IDs and invalid input before any writes', async () => {
  const client = { query() { throw new Error('Validation must precede SQL'); } };
  const rows = makeRows(2);
  await assert.rejects(runIngest(client, {
    month: 5, year: 2026, rows: [rows[0], rows[0]],
  }), /Duplicate Employee ID 100000/);
  await assert.rejects(runIngest(client, { month: 5, year: 2026, rows: [] }), /No employee rows/);
  await assert.rejects(runIngest(client, {
    month: 5, year: 2026, rows: [{ ...rows[0], branch: '' }],
  }), /has no ID or branch/);
  await assert.rejects(runIngest(client, {
    month: 5, year: 2026, rows: [{ ...rows[0], amount: Infinity }],
  }), /Invalid deduction amount/);
  await assert.rejects(runIngest(client, { month: 13, year: 2026, rows }), /out of range/);
  await assert.rejects(runIngest(client, { month: 5, year: 2026, rows, zoneName: ' ' }), /zone name/);
  for (const district of [undefined, null, '', '  ']) {
    await assert.rejects(runIngest(client, {
      month: 5, year: 2026, rows: [{ ...rows[0], district }],
    }), /Employee 100000 has no DISTRICT/);
  }
});

test('CSV and Excel retain the same normalized import shape', () => {
  const cells = [
    ['EMPLOYEE ID', 'NAME', 'BRANCH', 'SCALE', 'Contribution', 'DISTRICT'],
    ['100000', 'Member Zero', 'Branch 0', 'CK1', 0, 'Indore'],
    ['100001', 'Member One', 'Branch 1', 'SS1', 50, 'Dewas'],
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), 'Register');
  const excel = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  const csv = cells.map((r) => r.join(',')).join('\n');
  assert.deepEqual(parseUnionWorkbook(excel), parseUnionCsv(csv));
});

test('CSV and Excel read amount solely from the Contribution column and ignore SNO, BRANCH SOL, and other columns', () => {
  const cells = [
    ['AWARD STAFF CONTRIBUTION - KHANDWA ZONE - AUGUST 2026'],
    ['SNO', 'EMPLOYEE ID', 'EMPLOYEE NAME', 'BRANCH SOL', 'DESIGNATION', 'LOCATION DESCRIPTION', 'CATEGORY', 'SCALE', 'Monthly Contribution', 'UNION CODE-BHOPAL', 'TOTAL', 'DISTRICT'],
    [1, '167588', 'MUKESH RAJU CHOUBEY', 9516, 'SR CUSTOMER SERVICE ASSOCIATE', 'AHMEDPUR KHAIGAON', 'CK', 'CK1', 100, 999, 100, 'Khandwa'],
    [6, '213899', 'Sunny', 9536, 'SAFAI KARMACHARI CUM DAFTARY', 'AMLA TOWN', 'SS2', 'SS2', 50, 888, 50, 'betul'],
    [20, '230238', 'HIMANSHU SHARMA', 9975, 'CUSTOMER SERVICE ASSOCIATE', 'ATUDKHAS', 'CK', 'CK1', 0, 777, 0, 'Khandwa'],
    [30, '194743', 'VIKAS DINESH SANKATH', 'LD14', 'SAFAI KARMACHARI CUM DAFTARY', 'LDO KHANDWA', 'SS2', 'SS2', 50, 0, 50, 'Khandwa'],
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), 'union');
  const excel = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  const csv = cells.map((row) => row.join(',')).join('\n');
  const parsed = parseUnionCsv(csv);
  assert.deepEqual(parsed.unionCols, ['Monthly Contribution']);
  assert.deepEqual(parsed.rows.map((row) => row.amount), [100, 50, 0, 50]);
  assert.deepEqual(parsed.rows.map((row) => row.district), ['Khandwa', 'betul', 'Khandwa', 'Khandwa']);
  assert.deepEqual(parseUnionWorkbook(excel), parsed);
});

test('CSV and Excel find a complete header within the first five rows', async (context) => {
  const data = [
    ['S.NO', 'EMP ID', 'EMP NAME', 'LOCATION', 'GRADE', 'CONTRIBUTION', 'DISTRICT'],
    [1, '100000', 'Member Zero', 'Branch 0', 'CK1', 0, 'Indore'],
    [2, '100001', 'Member One', 'Branch 1', 'SS1', 50, 'Indore'],
  ];
  const expected = parseUnionCsv(data.map((row) => row.join(',')).join('\n'));
  const preamble = [
    ['Salary register deductions'],
    ['SN', 'Reference only'],
    [],
    ['EMPLOYEE ID', 'Register heading'],
  ];
  for (let headerRow = 1; headerRow <= 5; headerRow++) {
    await context.test(`header on row ${headerRow}`, () => {
      const cells = [...preamble.slice(0, headerRow - 1), ...data];
      const csv = cells.map((row) => row.join(',')).join('\n');
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), 'Register');
      const excel = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
      assert.deepEqual(parseUnionCsv(csv), expected);
      assert.deepEqual(parseUnionWorkbook(excel), expected);
    });
  }
});

test('CSV and Excel report header errors only after checking the first five rows', () => {
  const cases = [
    {
      cells: [
        ...Array.from({ length: 5 }, () => ['Salary register heading']),
        ['EMPLOYEE ID', 'NAME', 'BRANCH', 'SCALE', 'Contribution', 'DISTRICT'],
        ['100000', 'Member Zero', 'Branch 0', 'CK1', 100, 'Indore'],
      ],
      message: /first 5 rows/,
    },
    {
      cells: [
        ...Array.from({ length: 5 }, () => []),
        ['EMPLOYEE ID', 'NAME', 'BRANCH', 'SCALE', 'Contribution', 'DISTRICT'],
        ['100000', 'Member Zero', 'Branch 0', 'CK1', 100, 'Indore'],
      ],
      message: /first 5 rows/,
    },
    {
      cells: [['Salary register'], ['SN', 'NAME', 'BRANCH', 'SCALE', 'Contribution']],
      message: /Header is missing required columns/,
    },
    {
      cells: [['Salary register'], ['EMPLOYEE ID', 'NAME', 'BRANCH', 'SCALE', 'BRANCH SOL', 'UNION CODE-KHANDWA ZONE', 'DISTRICT']],
      message: /No Contribution column found/,
    },
    {
      cells: [['Salary register'], ['EMPLOYEE ID', 'NAME', 'BRANCH', 'SCALE', 'Monthly Contribution', 'Arrears Contribution', 'DISTRICT']],
      message: /Multiple Contribution columns found/,
    },
  ];
  for (const { cells, message } of cases) {
    const csv = cells.map((row) => row.join(',')).join('\n');
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), 'Register');
    const excel = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    const matches = (error) => error.status === 400 && message.test(error.message);
    assert.throws(() => parseUnionCsv(csv), matches);
    assert.throws(() => parseUnionWorkbook(excel), matches);
  }
});

test('CSV and Excel require DISTRICT and never treat it as a deduction', () => {
  const cases = [
    {
      cells: [
        ['EMPLOYEE ID', 'NAME', 'BRANCH', 'SCALE', 'Contribution'],
        ['100000', 'Member', 'Branch', 'CK1', 100],
      ],
      message: /missing required columns.*DISTRICT/,
    },
    {
      cells: [
        ['DISTRICT', 'EMPLOYEE ID', 'NAME', 'BRANCH', 'SCALE', 'Contribution'],
        [' ', '100000', 'Member', 'Branch', 'CK1', 100],
      ],
      message: /Employee 100000 on row 2 has no DISTRICT/,
    },
  ];
  for (const { cells, message } of cases) {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), 'Register');
    const csv = cells.map((row) => row.join(',')).join('\n');
    const matches = (error) => error.status === 400 && message.test(error.message);
    assert.throws(() => parseUnionCsv(csv), matches);
    for (const bookType of ['xlsx', 'xls']) {
      assert.throws(() => parseUnionWorkbook(XLSX.write(workbook, { type: 'buffer', bookType })), matches);
    }
  }
  const cells = [
    [' district ', 'GRADE', 'EMP ID', 'LOCATION', 'EMP NAME', 'Contribution'],
    ['  Sehore  ', 'CK1', '100000', 'Branch', 'Member', 100],
    ['123', 'SS1', '100001', 'Branch', 'Member Two', 50],
  ];
  const parsed = parseUnionCsv(cells.map((row) => row.join(',')).join('\n'));
  assert.deepEqual(parsed.unionCols, ['Contribution']);
  assert.deepEqual(parsed.rows.map((row) => [row.district, row.amount]), [['Sehore', 100], ['123', 50]]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), 'Register');
  for (const bookType of ['xlsx', 'xls']) {
    assert.deepEqual(parseUnionWorkbook(XLSX.write(workbook, { type: 'buffer', bookType })), parsed);
  }
});

test('bulk import PostgreSQL integration', {
  skip: !process.env.INGEST_TEST_DATABASE_URL,
}, async (t) => {
  const schema = `ingest_test_${randomUUID().replaceAll('-', '')}`;
  const connectionString = process.env.INGEST_TEST_DATABASE_URL;
  const client = new Client({ connectionString });
  await client.connect();
  const rows = makeRows();
  let queries = 0;
  const counted = {
    async query(sql, params) {
      queries++;
      return client.query(sql, params);
    },
  };
  async function transaction(action, db = client) {
    await db.query('BEGIN');
    try {
      const result = await action();
      await db.query('COMMIT');
      return result;
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  }
  async function count(table) {
    return Number((await client.query(`select count(*) as n from "${table}"`)).rows[0].n);
  }
  try {
    await client.query(`create schema "${schema}"`);
    await client.query(`set search_path to "${schema}"`);
    for (const file of fs.readdirSync(path.join(__dirname, 'migrations')).sort()) {
      if (!file.endsWith('.sql')) continue;
      let sql = fs.readFileSync(path.join(__dirname, 'migrations', file), 'utf8');
      // The legacy migration checks constraint names globally; scope its fixture
      // check so a populated application schema cannot mask this test constraint.
      sql = sql.replace(
        "conname = 'members_employee_id_key'",
        "conname = 'members_employee_id_key' and connamespace = current_schema()::regnamespace"
      );
      await client.query(sql);
    }

    let imported;
    await t.test('500 members use at most 24 queries with correct flags and totals', async () => {
      const start = performance.now();
      imported = await transaction(() => runIngest(counted, { month: 5, year: 2026, rows }));
      assert.ok(queries <= 24, `Expected <=24 queries, got ${queries}`);
      assert.equal(imported.employees.created, 500);
      assert.equal(imported.masters.branchesCreated, 87);
      assert.equal(imported.masters.categoriesCreated, 4);
      assert.equal(imported.contributions.totalAmount, rows.reduce((s, r) => s + r.amount, 0));
      assert.equal(imported.contributions.flaggedZero, 50);
      assert.equal(imported.flagged.length, rows.filter((r) => r.amount === 0 ||
        r.amount !== (r.scale.startsWith('CK') ? 100 : 50)).length);
      assert.equal(await count('members'), 500);
      assert.equal(await count('contributions'), 500);
      t.diagnostic(`500 members, 87 branches: ${queries} queries, ${(performance.now() - start).toFixed(1)} ms (test database)`);
    });

    await t.test('response-loss retry after commit preserves manual corrections and IDs', async () => {
      const before = (await client.query('select id from contributions order by id')).rows;
      await client.query(
        `update contributions set amount=125.50, received=true, remarks='Manually corrected'
         where member_id=(select id from members where employee_id=$1)`,
        [rows[0].employee_id]
      );
      queries = 0;
      const retry = await transaction(() => runIngest(counted, { month: 5, year: 2026, rows }));
      assert.deepEqual(retry, { ...imported, alreadyApplied: true });
      assert.equal(queries, 5);
      assert.equal(await count('members'), 500);
      assert.deepEqual((await client.query('select id from contributions order by id')).rows, before);
      const corrected = (await client.query(
        'select amount, received, remarks from contributions where remarks=$1', ['Manually corrected']
      )).rows[0];
      assert.equal(corrected.amount, '125.50');
      assert.equal(corrected.received, true);
    });

    await t.test('failure after deletion rolls back old draft, new masters and receipt', async () => {
      const changed = [{ ...rows[0], branch: 'New Branch', scale: 'CK9', amount: 45 }];
      const failing = {
        query(sql, params) {
          if (sql.startsWith('insert into contributions')) throw new Error('Injected mid-import failure');
          return client.query(sql, params);
        },
      };
      await assert.rejects(transaction(() => runIngest(failing, {
        month: 5, year: 2026, rows: changed,
      })), /Injected mid-import failure/);
      assert.equal(await count('contributions'), 500);
      assert.equal(await count('branches'), 87);
      assert.equal(await count('categories'), 4);
      assert.equal((await client.query('select amount from contributions where remarks=$1', ['Manually corrected'])).rows[0].amount, '125.50');
      const retry = await transaction(() => runIngest(client, { month: 5, year: 2026, rows }));
      assert.equal(retry.alreadyApplied, true);
    });

    await t.test('fresh failed month leaves nothing and can be retried in full', async () => {
      const failing = {
        query(sql, params) {
          if (sql.startsWith('update periods set import_hash')) throw new Error('Failure before receipt');
          return client.query(sql, params);
        },
      };
      await assert.rejects(transaction(() => runIngest(failing, {
        month: 6, year: 2026, rows,
      })), /Failure before receipt/);
      assert.equal(await count('periods'), 1);
      assert.equal(await count('contributions'), 500);
      const retry = await transaction(() => runIngest(client, { month: 6, year: 2026, rows }));
      assert.equal(retry.alreadyApplied, undefined);
      assert.equal(await count('members'), 500);
      assert.equal(await count('contributions'), 1000);
    });

    await t.test('changed file replaces draft, missing scale retains category, backfill preserves roster', async () => {
      const changed = [{ ...rows[0], name: 'Transferred', branch: 'New Branch', scale: '#N/A', mobile: null, joined_on: null, amount: 100 }];
      const result = await transaction(() => runIngest(client, { month: 6, year: 2026, rows: changed }));
      assert.equal(result.employees.markedLeft, 499);
      assert.equal(result.contributions.flaggedDiffers, 0);
      const member = (await client.query(
        `select m.name, m.mobile, m.joined_on::text, cat.code, b.name as branch
         from members m join categories cat on cat.id=m.category_id
         join branches b on b.id=m.branch_id where m.employee_id=$1`,
        [rows[0].employee_id]
      )).rows[0];
      assert.equal(member.name, 'Transferred');
      assert.equal(member.code, 'CK1');
      assert.equal(member.mobile, rows[0].mobile);
      assert.equal(member.joined_on, '2020-01-01');
      assert.equal(member.branch, 'New Branch');
      const backfill = await transaction(() => runIngest(client, { month: 4, year: 2026, rows }));
      assert.equal(backfill.isLatest, false);
      assert.equal(backfill.employees.unchanged, 500);
      assert.equal((await client.query('select name from members where employee_id=$1', [rows[0].employee_id])).rows[0].name, 'Transferred');
      assert.equal((await client.query('select count(*)::int as n from members where active')).rows[0].n, 1);
      assert.equal((await client.query('select distinct left_on::text from members where not active')).rows[0].left_on, '2026-06-30');
    });

    await t.test('concurrent same-file imports serialize and second returns receipt', async () => {
      const second = new Client({ connectionString });
      await second.connect();
      try {
        await second.query(`set search_path to "${schema}"`);
        const results = await Promise.all([
          transaction(() => runIngest(client, { month: 7, year: 2026, rows })),
          transaction(() => runIngest(second, { month: 7, year: 2026, rows }), second),
        ]);
        assert.equal(results.filter((r) => r.alreadyApplied).length, 1);
        assert.equal((await client.query('select count(*)::int as n from periods where month=7')).rows[0].n, 1);
        assert.equal(await count('members'), 500);
      } finally {
        await second.end();
      }
    });

    await t.test('final month accepts harmless retry but rejects changed file', async () => {
      await client.query("update periods set status='final' where month=7");
      assert.equal((await transaction(() => runIngest(client, { month: 7, year: 2026, rows }))).alreadyApplied, true);
      await assert.rejects(transaction(() => runIngest(client, {
        month: 7, year: 2026, rows: [{ ...rows[0], amount: 99 }],
      })), /finalized/);
      await client.query("update periods set status='draft', import_hash=null, import_summary=null where month=7");
      await client.query('delete from period_imports where period_id in (select id from periods where month=7)');
      const fresh = await transaction(() => runIngest(client, { month: 7, year: 2026, rows }));
      assert.equal(fresh.alreadyApplied, undefined);
    });

    await t.test('preview rollback stores no receipt or partial month', async () => {
      await client.query('BEGIN');
      try {
        await runIngest(client, { month: 8, year: 2026, rows });
      } finally {
        await client.query('ROLLBACK');
      }
      assert.equal((await client.query('select count(*)::int as n from periods where month=8')).rows[0].n, 0);
    });

    await t.test('disconnect before commit rolls back and a new connection can safely retry', async () => {
      const interrupted = new Client({ connectionString });
      await interrupted.connect();
      try {
        await interrupted.query(`set search_path to "${schema}"`);
        await interrupted.query('BEGIN');
        await runIngest(interrupted, { month: 9, year: 2026, rows });
      } finally {
        // PostgreSQL aborts the transaction when the connection ends without COMMIT.
        await interrupted.end();
      }
      assert.equal((await client.query('select count(*)::int as n from periods where month=9')).rows[0].n, 0);
      const fresh = new Client({ connectionString });
      await fresh.connect();
      try {
        await fresh.query(`set search_path to "${schema}"`);
        const first = await transaction(() => runIngest(fresh, { month: 9, year: 2026, rows }), fresh);
        assert.equal(first.employees.created, 0);
        assert.equal(first.alreadyApplied, undefined);
      } finally {
        await fresh.end();
      }
      const retry = await transaction(() => runIngest(client, { month: 9, year: 2026, rows }));
      assert.equal(retry.alreadyApplied, true);
      assert.equal(await count('members'), 500);
    });

    await t.test('zone files create multiple districts and replacements leave other zones untouched', async () => {
      const indoreRows = [
        { ...rows[0], employee_id: '600000', amount: 100 },
        { ...rows[1], employee_id: '600001', amount: 50 },
      ];
      const bhopalRows = [
        { ...rows[0], employee_id: '700000', district: 'Bhopal', branch: 'Shared Branch', amount: 100 },
        { ...rows[1], employee_id: '700001', district: 'Sehore', branch: 'Shared Branch', amount: 50 },
        { ...rows[2], employee_id: '700002', district: ' sehore ', branch: 'shared branch', amount: 100 },
      ];
      const indore = await transaction(() => runIngest(client, { month: 10, year: 2026, rows: indoreRows }));
      const bhopal = await transaction(() => runIngest(client, {
        month: 10, year: 2026, rows: bhopalRows, zoneName: 'Bhopal',
      }));
      assert.equal(bhopal.periodId, indore.periodId);
      assert.equal(bhopal.masters.districtsCreated, 2);
      assert.equal(bhopal.masters.branchesCreated, 2);
      assert.deepEqual(bhopal.districtNames, ['Bhopal', 'Sehore']);
      const hierarchy = (await client.query(
        `select m.employee_id, b.id as branch_id, d.name as district, z.name as zone
         from members m join branches b on b.id=m.branch_id
         join districts d on d.id=b.district_id join zones z on z.id=d.zone_id
         where m.employee_id=any($1::text[]) order by m.employee_id`,
        [bhopalRows.map((r) => r.employee_id)]
      )).rows;
      assert.deepEqual(hierarchy.map((r) => [r.district, r.zone]), [
        ['Bhopal', 'Bhopal'], ['Sehore', 'Bhopal'], ['Sehore', 'Bhopal'],
      ]);
      assert.notEqual(hierarchy[0].branch_id, hierarchy[1].branch_id);
      assert.equal(hierarchy[1].branch_id, hierarchy[2].branch_id);
      assert.equal((await client.query('select count(*)::int as n from contributions where period_id=$1', [indore.periodId])).rows[0].n, 5);
      assert.equal((await client.query('select count(*)::int as n from period_imports where period_id=$1', [indore.periodId])).rows[0].n, 2);
      await client.query(
        'update contributions set amount=125.50 where period_id=$1 and member_id=(select id from members where employee_id=$2)',
        [indore.periodId, '600000']
      );
      const retry = await transaction(() => runIngest(client, { month: 10, year: 2026, rows: indoreRows }));
      assert.equal(retry.alreadyApplied, true);
      const indoreBefore = (await client.query(
        `select c.id, m.employee_id, c.amount from contributions c join members m on m.id=c.member_id
         where c.period_id=$1 and m.employee_id=any($2::text[]) order by m.employee_id`,
        [indore.periodId, ['600000', '600001']]
      )).rows;
      assert.equal(indoreBefore[0].amount, '125.50');
      const replacement = await transaction(() => runIngest(client, {
        month: 10, year: 2026, rows: [{ ...bhopalRows[0], amount: 75 }], zoneName: 'Bhopal',
      }));
      assert.equal(replacement.employees.markedLeft, 2);
      const indoreAfter = (await client.query(
        `select c.id, m.employee_id, c.amount from contributions c join members m on m.id=c.member_id
         where c.period_id=$1 and m.employee_id=any($2::text[]) order by m.employee_id`,
        [indore.periodId, ['600000', '600001']]
      )).rows;
      assert.deepEqual(indoreAfter, indoreBefore);
      assert.equal((await client.query('select count(*)::int as n from contributions where period_id=$1', [indore.periodId])).rows[0].n, 3);
      assert.equal((await client.query("select bool_and(active) as active from members where employee_id in ('600000', '600001')")).rows[0].active, true);
      assert.equal((await client.query("select active from members where employee_id='700001'")).rows[0].active, false);
      const replacementRows = [{ ...rows[0], employee_id: '900000', district: 'Indore' }];
      await transaction(() => runIngest(client, {
        month: 10, year: 2026, rows: replacementRows, zoneName: 'Bhopal',
      }));
      assert.equal((await client.query('select count(*)::int as n from contributions where period_id=$1', [indore.periodId])).rows[0].n, 3);
      assert.equal((await client.query("select count(*)::int as n from districts where name='Indore'")).rows[0].n, 2);
      assert.equal((await client.query('select count(*)::int as n from period_imports where period_id=$1', [indore.periodId])).rows[0].n, 2);
      const replay = await transaction(() => runIngest(client, {
        month: 10, year: 2026, rows: bhopalRows, zoneName: 'Bhopal',
      }));
      assert.equal(replay.alreadyApplied, undefined);
      assert.equal(replay.contributions.total, 3);
      assert.equal((await transaction(() => runIngest(client, {
        month: 10, year: 2026, rows: bhopalRows, zoneName: 'Bhopal',
      }))).alreadyApplied, true);
    });

    await t.test('latest roster is zone-wide and older files preserve district assignments', async () => {
      const scope = { zoneName: 'Ujjain' };
      const firstRows = [
        { ...rows[0], employee_id: '950000', district: 'Ujjain' },
        { ...rows[1], employee_id: '950001', district: 'Dewas' },
      ];
      const first = await transaction(() => runIngest(client, { month: 4, year: 2026, rows: firstRows, ...scope }));
      assert.equal(first.isLatest, true);
      const latestRows = [{ ...firstRows[0], name: 'Latest Ujjain Member', district: 'Dewas' }];
      await transaction(() => runIngest(client, { month: 5, year: 2026, rows: latestRows, ...scope }));
      const backfill = await transaction(() => runIngest(client, {
        month: 4, year: 2026, rows: firstRows.map((row) => ({ ...row, name: 'Older Ujjain Member', amount: 80 })), ...scope,
      }));
      assert.equal(backfill.isLatest, false);
      assert.equal((await client.query("select name from members where employee_id='950000'")).rows[0].name, 'Latest Ujjain Member');
      const current = (await client.query(
        `select m.employee_id, m.active, d.name as district from members m
         join branches b on b.id=m.branch_id join districts d on d.id=b.district_id
         where m.employee_id in ('950000', '950001') order by m.employee_id`
      )).rows;
      assert.deepEqual(current, [
        { employee_id: '950000', active: true, district: 'Dewas' },
        { employee_id: '950001', active: false, district: 'Dewas' },
      ]);
      const history = (await client.query(
        `select d.name as district from contributions c join branches b on b.id=c.branch_id
         join districts d on d.id=b.district_id join members m on m.id=c.member_id
         where c.period_id=$1 and m.employee_id='950000'`, [first.periodId]
      )).rows[0];
      assert.equal(history.district, 'Ujjain');
    });

    await t.test('500 employees across 50 districts still use at most 24 queries', async () => {
      const manyDistricts = rows.map((row, i) => ({
        ...row, employee_id: String(980000 + i), district: `District ${i % 50}`,
      }));
      queries = 0;
      const result = await transaction(() => runIngest(counted, {
        month: 11, year: 2026, rows: manyDistricts, zoneName: 'Multi District Zone',
      }));
      assert.ok(queries <= 24, `Expected <=24 queries, got ${queries}`);
      assert.equal(result.masters.districtsCreated, 50);
      assert.equal(result.contributions.total, 500);
      assert.equal(result.districtNames.length, 50);
      t.diagnostic(`500 employees, 50 districts: ${queries} queries`);
    });
  } finally {
    await client.query(`drop schema if exists "${schema}" cascade`);
    await client.end();
  }
});
