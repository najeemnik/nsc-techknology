-- Phase 3 audit fix: reversed journal entries must be exactly as immutable as
-- posted ones. The original trigger only guarded OLD.status = 'posted', which
-- left reversed rows editable (including flipping them back to 'posted').
-- The only permitted update remains the posted → reversed transition itself.

DROP TRIGGER IF EXISTS trg_je_block_update;

CREATE TRIGGER trg_je_block_update
BEFORE UPDATE ON journal_entries
WHEN OLD.status IN ('posted','reversed')
  AND NOT (
    OLD.status = 'posted'
    AND NEW.status = 'reversed'
    AND NEW.id = OLD.id
    AND NEW.tenant_id = OLD.tenant_id
    AND NEW.entry_no = OLD.entry_no
    AND NEW.entry_date = OLD.entry_date
    AND NEW.period_id = OLD.period_id
    AND NEW.description = OLD.description
    AND NEW.source_module = OLD.source_module
    AND NEW.source_ref = OLD.source_ref
    AND NEW.is_opening = OLD.is_opening
    AND NEW.reversal_of = OLD.reversal_of
    AND NEW.created_by = OLD.created_by
    AND NEW.posted_by = OLD.posted_by
  )
BEGIN
  SELECT RAISE(ABORT, 'posted_entry_immutable');
END;
