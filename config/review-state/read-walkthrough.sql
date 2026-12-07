SELECT document FROM walkthroughs WHERE cache_key = ? AND length(CAST(document AS BLOB)) <= 8388608;
