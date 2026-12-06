// Posts the site's customer ID (or reference) to LESCO's customer menu, as MeterGuard's "Open bill" button does.
const job = JSON.parse(decodeURIComponent(location.hash.slice(1)));
const f = document.createElement('form');
f.method = 'POST'; f.action = 'https://bill.lesco.gov.pk:36269/Modules/CustomerBillN/CustomerMenu.asp';
const ref = job.ref || '';
const fields = job.consumer
  ? [['txtCustID', job.consumer], ['btnViewMenu', 'Customer Menu']]
  : [['txtBatchNo', ref.slice(0, 2)], ['txtSubDiv', ref.slice(2, 7)], ['txtRefNo', ref.slice(7)], ['cmbRU', job.ru || 'U'], ['btnViewMenu', 'Customer Menu']];
for (const [k, v] of fields) { const i = document.createElement('input'); i.type = 'hidden'; i.name = k; i.value = v; f.appendChild(i); }
document.body.appendChild(f); f.submit();
