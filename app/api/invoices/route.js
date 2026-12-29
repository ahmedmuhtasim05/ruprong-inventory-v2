import { NextResponse } from 'next/server';
import { db } from '../../../lib/db';
import { ensureInit } from '../../../lib/init';

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const search = searchParams.get('search') || '';

  let result;
  if (search) {
    result = await db.query(
      `SELECT * FROM invoices WHERE LOWER(invoice_no) LIKE LOWER($1) OR LOWER(customer_name) LIKE LOWER($2) OR LOWER(customer_phone) LIKE LOWER($3) OR LOWER(parcel_id) LIKE LOWER($4) ORDER BY id DESC`,
      [`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`]
    );
  } else {
    result = await db.query('SELECT * FROM invoices ORDER BY id DESC');
  }

  return NextResponse.json({ invoices: result.rows });
}

export async function POST(request) {
  // Heal an outdated database schema once per server instance before the
  // transaction below runs (the stock-deduction UPDATE references
  // items.updated_at / items.sold_out_at, which are missing on databases
  // created by older versions of the app).
  await ensureInit();
  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const body = await request.json();
    const { invoice_no, invoice_date, customer_name, customer_phone, customer_address, parcel_id, discount_type, discount_value, delivery_charge, line_items } = body;

    if (!customer_name) {
      await client.query('ROLLBACK');
      return NextResponse.json({ error: 'Customer name is required' }, { status: 400 });
    }
    if (!line_items || line_items.length === 0) {
      await client.query('ROLLBACK');
      return NextResponse.json({ error: 'At least one item is required' }, { status: 400 });
    }

    // Validate quantities and total up requested stock per inventory item
    const requestedByItem = new Map();
    for (const li of line_items) {
      const qty = parseInt(li.quantity, 10);
      if (!Number.isFinite(qty) || qty <= 0) {
        await client.query('ROLLBACK');
        return NextResponse.json({ error: 'Line item quantity must be a positive number' }, { status: 400 });
      }
      if (li.item_id) {
        const key = String(li.item_id);
        requestedByItem.set(key, (requestedByItem.get(key) || 0) + qty);
      }
    }

    // Server-side stock validation (the UI already enforces this)
    if (requestedByItem.size > 0) {
      const ids = [...requestedByItem.keys()].map(Number);
      const placeholders = ids.map(() => '?').join(', ');
      const stockResult = await client.query(
        `SELECT id, name, quantity FROM items WHERE id IN (${placeholders})`,
        ids
      );
      const insufficient = [];
      for (const row of stockResult.rows) {
        const requested = requestedByItem.get(String(row.id)) || 0;
        if (requested > row.quantity) {
          insufficient.push(`${row.name}: ${requested} requested, only ${row.quantity} in stock`);
        }
      }
      if (insufficient.length > 0) {
        await client.query('ROLLBACK');
        return NextResponse.json({ error: 'Insufficient stock', details: insufficient }, { status: 400 });
      }
    }

    // Calculate total
    let subtotal = 0;
    for (const li of line_items) {
      subtotal += parseFloat(li.line_total) || 0;
    }
    const dVal = parseFloat(discount_value) || 0;
    let discountAmount = discount_type === 'percent' ? subtotal * (dVal / 100) : dVal;
    discountAmount = Math.max(0, Math.min(discountAmount, subtotal));
    const delivery = parseFloat(delivery_charge) || 0;
    const total = subtotal - discountAmount + delivery;

    // Insert invoice. If the provided invoice_no already exists (e.g. the
    // browser tab was open while another device created an invoice, or the
    // number box was empty), fall back to a freshly computed number.
    let invoice = null;
    let currentNo = invoice_no;
    for (let attempt = 0; attempt < 3 && !invoice; attempt++) {
      if (!currentNo) currentNo = await nextInvoiceNo(client);
      try {
        const invInsert = await client.query(
          `INSERT INTO invoices (invoice_no, invoice_date, customer_name, customer_phone, customer_address, parcel_id, discount_type, discount_value, delivery_charge, total)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [currentNo, invoice_date, customer_name, customer_phone || '', customer_address || '', parcel_id || '', discount_type || 'none', dVal, delivery, total]
        );
        const invResult = await client.query('SELECT * FROM invoices WHERE id = $1', [invInsert.insertId]);
        invoice = invResult.rows[0];
      } catch (err) {
        if (err.code === '23505' && attempt < 2) {
          // Duplicate invoice number — regenerate and retry.
          currentNo = await nextInvoiceNo(client);
          continue;
        }
        throw err;
      }
    }

    // Insert line items and deduct stock
    for (const li of line_items) {
      await client.query(
        `INSERT INTO invoice_items (invoice_id, item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [invoice.id, li.item_id, li.description, li.quantity, li.unit_price, li.line_total]
      );

      // Deduct stock; freeze the aging clock when it sells out
      if (li.item_id) {
        await client.query(
          `UPDATE items SET quantity = quantity - $1, updated_at = NOW(),
           sold_out_at = CASE WHEN quantity - $1 <= 0 THEN NOW() ELSE NULL END
           WHERE id = $2`,
          [li.quantity, li.item_id]
        );
      }
    }

    await client.query('COMMIT');
    return NextResponse.json({ invoice }, { status: 201 });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* connection may already be broken */ }
    console.error('Failed to create invoice:', error);
    // Surface the underlying reason so problems are diagnosable instead of
    // a generic message.
    const reason = error && error.message ? error.message : 'unknown error';
    return NextResponse.json({ error: `Failed to create invoice: ${reason}` }, { status: 500 });
  } finally {
    client.release();
  }
}

// Computes the next free invoice number from the highest numeric suffix
// already in the table (works regardless of which columns exist).
async function nextInvoiceNo(client) {
  const result = await client.query('SELECT invoice_no FROM invoices');
  let maxNum = 0;
  for (const row of result.rows) {
    const m = String(row.invoice_no || '').match(/(\d+)(?!.*\d)/);
    if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
  }
  return `INV-${String(maxNum + 1).padStart(4, '0')}`;
}
