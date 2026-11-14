import { NextResponse } from 'next/server';
import { db } from '../../../../lib/db';

export async function GET() {
  // Scan every invoice number for its highest numeric suffix instead of
  // relying on created_at ordering (some databases have no created_at
  // column, and the newest-created row is not always the highest number).
  const result = await db.query('SELECT invoice_no FROM invoices');

  let maxNum = 0;
  for (const row of result.rows) {
    const m = String(row.invoice_no || '').match(/(\d+)(?!.*\d)/);
    if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
  }

  return NextResponse.json({ invoice_no: `INV-${String(maxNum + 1).padStart(4, '0')}` });
}
