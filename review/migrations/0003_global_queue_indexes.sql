CREATE INDEX review_global_pending ON review_candidates(priority DESC, doi DESC)
    WHERE status = 'pending' AND available = 1;
CREATE INDEX review_global_decided ON review_candidates(status, priority DESC, doi DESC);
CREATE INDEX review_global_ready ON review_candidates(priority DESC, doi DESC)
    WHERE status <> 'pending' AND apply_state IN ('none', 'failed');
