-- Phase 7: Reports & Dashboards + Invoices & PDF ship.
UPDATE modules SET availability = 'available'
 WHERE code IN ('reports', 'invoices_pdf');

-- Invoice template / designer configuration (one default per tenant, many named).
CREATE TABLE IF NOT EXISTS invoice_templates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  is_default   INTEGER NOT NULL DEFAULT 0,
  config       TEXT NOT NULL,                    -- JSON: logo, colors, columns, paper, margins, ...
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);
CREATE INDEX IF NOT EXISTS idx_inv_tmpl_tenant ON invoice_templates(tenant_id);

-- Persisted PDF documents: original bytes + access-controlled metadata.
-- template_snapshot preserves the design used at generation time (historical fidelity).
CREATE TABLE IF NOT EXISTS invoice_documents (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  doc_type          TEXT NOT NULL CHECK (doc_type IN (
                      'sales_invoice', 'purchase_invoice', 'quotation', 'credit_note',
                      'debit_note', 'warranty_card', 'repair_receipt', 'statement')),
  doc_ref           TEXT NOT NULL,               -- record id (sale/purchase/...) or synthetic ref
  number            TEXT NOT NULL,
  doc_date          TEXT NOT NULL,
  party_name        TEXT,
  total             TEXT NOT NULL DEFAULT '0',
  currency          TEXT NOT NULL DEFAULT 'AFN',
  paper_size        TEXT NOT NULL DEFAULT 'A4',
  locale            TEXT NOT NULL DEFAULT 'en',
  template_snapshot TEXT NOT NULL,               -- JSON config frozen at generation
  mime              TEXT NOT NULL DEFAULT 'application/pdf',
  byte_size         INTEGER NOT NULL,
  pdf               BLOB NOT NULL,               -- original PDF bytes (persistent DB storage)
  generated_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, doc_type, doc_ref)
);
CREATE INDEX IF NOT EXISTS idx_inv_doc_tenant ON invoice_documents(tenant_id, doc_type, created_at);
