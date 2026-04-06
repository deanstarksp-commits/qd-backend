require('dotenv').config();
const client = require('twilio')(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

async function fetchLogs() {
  try {
    const notifications = await client.messages.list({limit: 1}); // wait, calls actually throw notifications
    const calls = await client.calls.list({limit: 5});
    console.log('\n--- LATEST 5 CALLS ---');
    calls.forEach(c => {
       console.log(`SID: ${c.sid} | Date: ${c.dateCreated.toISOString()} | To: ${c.to} | Status: ${c.status} | Err: ${c.errorMessage || 'none'}`);
    });
    
    console.log('\n--- SYSTEM ALERTS ---');
    const notifs = await client.monitor.alerts.list({ limit: 3 });
    for (const n of notifs) {
       console.log(`\nAlert: ${n.alertText.substring(0, 50)}`);
    }
  } catch(e) {
    console.error(e);
  }
}
fetchLogs();
