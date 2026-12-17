// LINE notifications to the staff group (§LINE-5): pure text builders.

export function newTicketText({ id, member_name, staff_name, branch_name }) {
  return [`🆕 คิวใหม่ บิล #${id}`, member_name || 'ลูกค้าทั่วไป', branch_name, staff_name && `ช่าง ${staff_name}`]
    .filter(Boolean).join(' · ');
}
