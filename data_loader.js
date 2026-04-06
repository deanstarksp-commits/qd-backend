const xlsx = require('xlsx');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const EXCEL_PATH = path.join(__dirname, '../test_tenants.xlsx');
const DB_PATH = path.join(__dirname, 'tenants.db');

function initDatabase() {
    return new Promise((resolve, reject) => {
        // Delete existing DB on startup to reload fresh
        if (fs.existsSync(DB_PATH)) {
            fs.unlinkSync(DB_PATH);
        }
        
        const db = new sqlite3.Database(DB_PATH, (err) => {
            if (err) return reject(err);
            console.log('Connected to SQLite DB.');
        });

        const schema = `
            CREATE TABLE suites (
                suite_number TEXT PRIMARY KEY,
                suite_phone TEXT,
                
                primary_surname TEXT,
                primary_firstname TEXT,
                primary_mobile TEXT,
                primary_email1 TEXT,
                primary_email2 TEXT,

                secondary_surname TEXT,
                secondary_firstname TEXT,
                secondary_mobile TEXT,
                secondary_email1 TEXT,
                secondary_email2 TEXT,

                sub1_surname TEXT,
                sub1_firstname TEXT,
                sub1_mobile TEXT,
                sub1_email1 TEXT,
                sub1_email2 TEXT,

                sub2_surname TEXT,
                sub2_firstname TEXT,
                sub2_mobile TEXT,
                sub2_email1 TEXT,
                sub2_email2 TEXT,

                sub3_surname TEXT,
                sub3_firstname TEXT,
                sub3_mobile TEXT,
                sub3_email1 TEXT,
                sub3_email2 TEXT
            );
        `;

        db.exec(schema, (err) => {
            if (err) return reject(err);
            resolve(db);
        });
    });
}

async function loadData() {
    console.log('Reading Excel file...');
    if (!fs.existsSync(EXCEL_PATH)) {
        console.error('Master Excel file not found!');
        return null;
    }

    const workbook = xlsx.readFile(EXCEL_PATH);
    const sheetName = workbook.SheetNames[0];
    const data = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);

    const db = await initDatabase();
    
    console.log('Inserting records...');
    const stmt = db.prepare(`
        INSERT INTO suites (
            suite_number, suite_phone,
            primary_surname, primary_firstname, primary_mobile, primary_email1, primary_email2,
            secondary_surname, secondary_firstname, secondary_mobile, secondary_email1, secondary_email2,
            sub1_surname, sub1_firstname, sub1_mobile, sub1_email1, sub1_email2,
            sub2_surname, sub2_firstname, sub2_mobile, sub2_email1, sub2_email2,
            sub3_surname, sub3_firstname, sub3_mobile, sub3_email1, sub3_email2
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);

    db.serialize(() => {
        db.run('BEGIN TRANSACTION');
        for (const row of data) {
            stmt.run(
                row['Suite Number'] || '',
                row['Suite Phone Number'] || '',

                row['Primary Tenant Surname'] || '',
                row['Primary Tenant First Name'] || '',
                row['Primary Tenant Mobile Number'] || '',
                row['Primary Tenant Email 1'] || '',
                row['Primary Tenant Email 2'] || '',

                row['Secondary Tenant Surname'] || '',
                row['Secondary Tenant First Name'] || '',
                row['Secondary Tenant Mobile Number'] || '',
                row['Secondary Tenant Email 1'] || '',
                row['Secondary Tenant Email 2'] || '',

                row['Subtenant 1 Surname'] || '',
                row['Subtenant 1 First Name'] || '',
                row['Subtenant 1 Mobile Number'] || '',
                row['Subtenant 1 Email 1'] || '',
                row['Subtenant 1 Email 2'] || '',
                
                row['Subtenant 2 Surname'] || '',
                row['Subtenant 2 First Name'] || '',
                row['Subtenant 2 Mobile Number'] || '',
                row['Subtenant 2 Email 1'] || '',
                row['Subtenant 2 Email 2'] || '',

                row['Subtenant 3 Surname'] || '',
                row['Subtenant 3 First Name'] || '',
                row['Subtenant 3 Mobile Number'] || '',
                row['Subtenant 3 Email 1'] || '',
                row['Subtenant 3 Email 2'] || ''
            );
        }
        db.run('COMMIT');
    });

    stmt.finalize();
    console.log(`Successfully ingested ${data.length} records into SQLite database.`);
    return db;
}

module.exports = { loadData };
