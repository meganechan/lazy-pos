// LINE notifications to the staff group (§LINE-5): pure text builders.
// Figures follow /api/reports: success payments made that business day,
// attributed to the ticket's technician (assigned, else whoever opened it).

const baht = (n) => '฿' + Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
const dm = (day) => { const [, m, d] = day.split('-'); return `${Number(d)}/${Number(m)}`; };

// branches = [{ name, revenue, bills, staff: [{ name, bills, amount }] }]
// One branch → no branch headings. showRevenue=false → counts only (owner may
// not want staff to see money in the group).
export function summaryMessage(day, branches, showRevenue) {
  const many = branches.length > 1;
  const lines = [`📊 สรุปยอด ${dm(day)}`];
  for (const b of branches) {
    const head = `${many ? b.name + ': ' : ''}${b.bills} บิล${showRevenue ? ' · ' + baht(b.revenue) : ''}`;
    lines.push(head);
    for (const s of b.staff) lines.push(`  ${s.name || '—'} ${s.bills} บิล${showRevenue ? ' ' + baht(s.amount) : ''}`);
  }
  if (many && showRevenue) lines.push(`รวม ${branches.reduce((n, b) => n + b.bills, 0)} บิล · ${baht(branches.reduce((n, b) => n + b.revenue, 0))}`);
  return lines.join('\n');
}

export function newTicketText({ id, member_name, staff_name, branch_name }) {
  return [`🆕 คิวใหม่ บิล #${id}`, member_name || 'ลูกค้าทั่วไป', branch_name, staff_name && `ช่าง ${staff_name}`]
    .filter(Boolean).join(' · ');
}

export function previousDay(day) {
  const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
