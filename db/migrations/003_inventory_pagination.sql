CREATE INDEX tow_events_inventory_page_idx
  ON tow_events (company_id, tow_date DESC, id DESC)
  WHERE release_status <> 'released';

CREATE INDEX tow_events_driver_inventory_page_idx
  ON tow_events (company_id, created_by, tow_date DESC, id DESC)
  WHERE release_status <> 'released';
