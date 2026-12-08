//+------------------------------------------------------------------+
//| HuseynovlarFeedAdapter.mq5                                       |
//| READ-ONLY · ZERO DLL IMPORTS · WINE-COMPATIBLE · PROTOCOL V2     |
//|                                                                  |
//| Native Multi-Symbol Market Data Capture Adapter for MT5 (v2.19)  |
//| - Strictly READ-ONLY: zero order/position/account mutations.     |
//| - Pure non-blocking RFC 6455 WebSocket client over native MQL5   |
//|   sockets (SocketCreate/Connect/TlsHandshake/Send/Read/Close).   |
//| - Monotonic sub-second NowUtcMs() calibration (eliminates        |
//|   negative capture latency while preserving real clock skew).    |
//| - Transactional cursor advancement with honest same-ms           |
//|   classification (multiset reorder vs signature mismatch vs      |
//|   count shrink) & Gap Storm elimination.                         |
//| - Four-stage watermarks: captured / queued / transmitted / acked |
//|   with exact acked-only dirty checkpointing for crash safety.    |
//| - Independent multi-chunk gap recovery cursor with separated     |
//|   rec_scan_floor_msc + per-instrument gap state machine.         |
//| - Adaptive deadline-driven HOT/WARM/COLD/IDLE EWMA scheduler     |
//|   with fair snapshot Round Robin and anti-starvation rescue.     |
//| - Unified adaptive OnTimer cycle deadline (zero budget overrun). |
//| - Extended same-ms multiplicity (>64 / >256 via FNV-1a hash).    |
//| - Optional Fast Quote Lane (InpEnableFastQuoteLane=false).       |
//| - Real backpressure with high/low watermarks & hysteresis.       |
//| - Bounded CopyTicksRange chunks + zero hot-loop ArrayResize.     |
//| - Interleaved transport drain (pre / mid / post capture) and     |
//|   peek-before-pop in-flight frame safety across partial sends    |
//|   and disconnects.                                               |
//| - Pinned Active Fast-Lane prioritized BEFORE recovery & bg scan, |
//|   event-driven bounded non-blocking OnTick flush (<=300us) &     |
//|   5ms pinned_active cadence for instant chart smoothness.        |
//| - Separate latency telemetry for live capture, recovery,         |
//|   transport, scan duration, timer jitter, and polling lag.       |
//+------------------------------------------------------------------+
#property copyright "Huseynovlar Terminal"
#property version   "2.19"
#property strict

//--- Input parameters (read-only capture & local IPC knobs; NEVER hardcode secrets)
input string InpFeedId                  = "main-exness";
input string InpProviderId              = "mt5_exness";
input string InpServerId                = "default";    // Production default: "default"
input string InpAccountType             = "standard";   // Matches Python V2 MT5_ACCOUNT_TYPE
input string InpStripSuffixes           = "m,c";        // Broker suffix stripping for canonical_symbol only
input string InpBridgeHost              = "127.0.0.1";  // Loopback-only local Python V2 IPC bridge
input int    InpBridgePort              = 18765;        // Local WebSocket IPC port
input string InpBridgePath              = "/native-ipc";
input bool   InpUseTLS                  = false;        // false for loopback 127.0.0.1, true enables SocketTlsHandshake
input string InpAuthHeaderName          = "X-Native-Bridge-Token";
input string InpAuthToken               = "";           // Optional runtime input; prefer InpAuthTokenFile
input string InpAuthTokenFile           = "huseynovlar_native_ipc.token"; // MQL5/Files/<file>
input int    InpScanIntervalMs          = 15;           // Timer cadence (ms)
input int    InpCycleBudgetUs           = 11000;        // Unified adaptive OnTimer cycle deadline (us)
input int    InpMaxTicksPerPull         = 256;          // Bounded per-symbol CopyTicksRange chunk
input int    InpOverlapWindowMs         = 2;            // Overlap window (ms) for same-ms multiplicity check
input int    InpRingCapacity            = 16384;        // Bounded outbound JSON tick ring capacity
input int    InpRetransmitCapacity      = 8192;         // v2.19: bounded retransmission buffer (unacked tick_batch frames)
input int    InpRtxMinResendMs          = 200;          // v2.19: min interval before the same frame can be retransmitted again
input int    InpDrainMaxFramesPerTick   = 96;           // Max ring frames drained per OnTimer tick
input int    InpDrainBudgetUs           = 3500;         // Max transport drain budget (us) per phase
input int    InpCaptureBudgetUs         = 6500;         // Max capture time budget (us) per OnTimer tick
input int    InpRecoveryBudgetUs        = 2500;         // Max recovery time budget (us) per OnTimer tick
input int    InpBackpressureHighPct     = 75;           // Pause new live capture above high watermark (%)
input int    InpBackpressureLowPct      = 40;           // Resume live capture below low watermark (%)
input int    InpRecoveryCeilingPct      = 60;           // Allow gap recovery while ring <= ceiling (%)
input int    InpHeartbeatIntervalSec    = 5;            // Heartbeat emission cadence (sec)
input int    InpCatalogRescanSec        = 30;           // Dynamic new-symbol discovery cadence (sec)
input int    InpReconnectBaseMs         = 500;          // Initial exponential backoff (ms)
input int    InpReconnectMaxMs          = 15000;        // Max exponential backoff (ms)
input bool   InpEnableDom               = true;         // Enable OnBookEvent for subscribed DOM symbols
input bool   InpEnableCheckpoint        = true;         // Persist acked per-symbol cursors to MQL5/Files
input string InpCheckpointFile          = "huseynovlar_feed_checkpoint.csv";
input int    InpCheckpointIntervalSec   = 10;           // Checkpoint save cadence (sec)
input bool   InpShadowMode              = false;        // Tag metadata for native_shadow runs
input bool   InpEnableFastQuoteLane     = false;        // Additive Fast Quote Lane (OFF by default; zero artificial ticks)

//--- Constants
#define MAX_SAME_MS_SIGS          256
#define UNACKED_BATCH_HIST        32
#define MAX_WS_FRAME_BYTES        4194304
#define MAX_TX_CHUNK_BYTES        65536
#define CTRL_RING_CAPACITY        512
#define LATENCY_WINDOW_SIZE       1024
#define CAPTURE_SLICE_SYMBOLS     12
#define MAX_DEADLINE_PER_TICK     64
#define MAX_HOT_PER_TICK          128
#define MAX_WARM_PER_TICK         64
#define MAX_CATALOG_PER_TICK      64
#define MAX_GAP_RECOVER_PER_TICK  8
#define MAX_PENDING_GAPS          64
#define GAP_EMIT_COOLDOWN_MS      5000
#define SYMBOL_MAX_POLL_AGE_MS    750
#define PINNED_ACTIVE_POLL_INTERVAL_MS 5
#define ONTICK_FLUSH_BUDGET_US    300
#define ONTICK_FLUSH_MAX_FRAMES   2
#define HOT_POLL_INTERVAL_MS      20
#define WARM_POLL_INTERVAL_MS     80
#define COLD_POLL_INTERVAL_MS     250
#define IDLE_POLL_INTERVAL_MS     550
#define COPYTICKS_MAX_SPAN_MS     60000
#define RECOVERY_CHUNK_SPAN_MS    60000
#define ACTIVE_DEMOTE_MS          10000
#define WS_GUID                   "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

//--- WebSocket connection state machine
enum ENUM_WS_STATE
{
   WS_STATE_DISCONNECTED      = 0,
   WS_STATE_HANDSHAKE_SENDING = 1,
   WS_STATE_HANDSHAKE_READING = 2,
   WS_STATE_OPEN              = 3
};

//--- Per-instrument gap state machine (eliminates GAP storm)
enum ENUM_GAP_STATE
{
   GAP_STATE_NONE             = 0,
   GAP_STATE_OPEN_UNNOTIFIED  = 1,
   GAP_STATE_NOTIFIED         = 2,
   GAP_STATE_RECOVERING       = 3
};

//--- Adaptive EWMA activity classes for deadline-driven scheduler (v2.11)
enum ENUM_SYMBOL_CLASS
{
   SYM_CLASS_IDLE             = 0,
   SYM_CLASS_COLD             = 1,
   SYM_CLASS_WARM             = 2,
   SYM_CLASS_HOT              = 3
};

//--- Per-symbol incremental cursor state with 4-stage watermarks & independent recovery cursor
struct SymbolCursor
{
   string         broker_symbol;
   string         broker_symbol_esc;
   string         canonical_symbol;
   string         instrument_id;
   string         instrument_id_esc;
   string         asset_class;
   string         chart_mode;
   int            digits;
   double         point;
   double         tick_size;
   double         contract_size;
   bool           selected;

   // Stage 1/2: Committed (queued into ring) watermark — advanced ONLY after RingPush succeeds
   long           committed_time_msc;
   long           live_scan_floor_msc;
   int            committed_ms_count;
   ulong          committed_ms_hash;
   string         committed_ms_sigs[MAX_SAME_MS_SIGS];
   double         committed_mid;
   bool           has_committed_mid;
   ulong          committed_seq;

   // Stage 3: Transmitted watermark — advanced ONLY after full WebSocket frame send completes
   ulong          transmitted_seq;
   long           transmitted_time_msc;

   // Stage 4: Acknowledged watermark — advanced ONLY on valid inbound ACK from bridge
   ulong          acked_seq;
   long           acked_time_msc;
   int            acked_ms_count;
   ulong          acked_ms_hash;
   string         acked_ms_sigs[MAX_SAME_MS_SIGS];

   // Bounded transmitted-batch history for exact ACK -> timestamp mapping
   ulong          ub_seq[UNACKED_BATCH_HIST];
   long           ub_time_msc[UNACKED_BATCH_HIST];
   int            ub_ms_count[UNACKED_BATCH_HIST];
   int            ub_head;
   int            ub_count;

   // DOM state
   ulong          dom_seq;
   bool           dom_subscribed;

   // Adaptive deadline-driven scheduler state (v2.11+)
   bool           is_active;
   bool           pinned_active;
   ENUM_SYMBOL_CLASS sym_class;
   double         activity_ewma;
   ulong          next_due_ms;
   ulong          last_activity_ms;
   ulong          last_polled_ms;
   ulong          last_cycle_id;
   long           fast_quote_time_msc;

   // Independent recovery cursor & gap state machine (separated rec_scan_floor_msc)
   bool           needs_gap_recovery;
   ENUM_GAP_STATE gap_state;
   long           rec_cursor_time_msc;
   long           rec_scan_floor_msc;
   int            rec_cursor_ms_count;
   ulong          rec_cursor_ms_hash;
   string         rec_cursor_ms_sigs[MAX_SAME_MS_SIGS];
   long           rec_target_time_msc;
   ulong          rec_from_seq;
   string         rec_reason;
   long           gap_coalesced_from_ms;
   long           gap_coalesced_to_ms;
   ulong          gap_coalesced_from_seq;
   ulong          gap_coalesced_to_seq;
   ulong          gap_last_emitted_ms;
   ulong          gap_coalesced_events;

   // Per-symbol counters
   ulong          ticks_captured;
   ulong          ambiguous_overlaps;
   long           last_overlap_gap_msc;   // base ms for which an overlap gap was already reported (no re-open)
};

//--- Bounded latency sample window (honest p50 / p95 / p99 / p99.9 / max)
struct LatencyWindow
{
   double   samples[LATENCY_WINDOW_SIZE];
   int      write_idx;
   int      count;
   ulong    total_observations;
   double   min_val;
   double   max_val;
   bool     has_vals;
};

//--- Priority control frame queue item (Pong / Close / hello / catalog / heartbeat / gap)
struct CtrlFrame
{
   uchar    opcode;
   uchar    payload[];
   bool     is_gap;
   int      gap_sym_idx;
};

//--- Telemetry counters (POD-only so ZeroMemory is 100% safe)
struct CaptureMetrics
{
   ulong    scans_total;
   ulong    last_scan_start_us;
   ulong    last_scan_duration_us;
   ulong    max_scan_duration_us;
   long     last_timer_jitter_us;
   long     max_abs_jitter_us;

   // Separate attempted / enqueued / transmitted / acked / dropped counters
   ulong    frames_attempted;
   ulong    frames_enqueued;
   ulong    frames_transmitted;
   ulong    tick_batches_transmitted;
   ulong    dom_frames_transmitted;
   ulong    frames_acked;
   ulong    frames_dropped_overflow;

   ulong    ticks_attempted;
   ulong    ticks_enqueued;
   ulong    ticks_transmitted;
   ulong    ticks_acked;
   ulong    ticks_enqueue_rejected;
   ulong    recovered_ticks;

   // Separate GAP & same-ms classification counters (honest, no storm, no suppression)
   ulong    gaps_detected;
   ulong    gaps_coalesced;
   ulong    gaps_enqueued;
   ulong    gaps_sent;
   ulong    gaps_dropped;
   ulong    same_ms_reordered;
   ulong    same_ms_sig_mismatches;
   ulong    same_ms_count_shrinks;
   ulong    same_ms_cache_compactions;
   ulong    unrecoverable_overlap_gaps;
   long     broker_tz_offset_ms;
   long     broker_clock_skew_ms;

   // Scheduler & backpressure telemetry
   ulong    max_polling_age_ms;
   ulong    starvation_count;
   ulong    backpressure_episodes;
   ulong    backpressure_paused_cycles;
   ulong    inflight_requeued_on_disconnect;

   ulong    copyticks_errors;
   ulong    dom_events_total;
   ulong    dom_add_count;
   ulong    dom_release_count;
   ulong    ws_reconnects;
   ulong    ws_pings_received;
   ulong    ws_pongs_sent;
   ulong    acks_received;
   ulong    resumes_received;

   ulong    rate_window_start_ms;
   ulong    rate_window_ticks;
   ulong    rate_window_frames;
   double   ticks_per_sec;
   double   frames_per_sec;
};

//--- Globals: catalog & cursors
SymbolCursor   g_cursors[];
int            g_symbol_count        = 0;
int            g_active_rr_index     = 0;
int            g_warm_rr_index       = 0;
int            g_catalog_rr_index    = 0;
int            g_deadline_rr_index   = 0;
int            g_recovery_rr_index   = 0;
ulong          g_cycle_id            = 0;
int            g_catalog_revision    = 0;
string         g_stream_epoch        = "";
string         g_feed_id_esc         = "";
string         g_provider_id_esc     = "";
string         g_stream_epoch_esc    = "";
string         g_effective_server    = "default";
string         g_effective_acct      = "standard";
string         g_auth_token          = "";
string         g_strip_suffixes[];
int            g_strip_suffix_cnt    = 0;
string         g_sub_failures[];
int            g_sub_failure_cnt     = 0;
bool           g_checkpoint_dirty    = false;

//--- Globals: reusable scratch arrays (eliminates hot-loop ArrayResize)
MqlTick        g_scratch_ticks[];
int            g_scratch_same_idx[];
int            g_scratch_newer_idx[];
int            g_scratch_accept_idx[];
int            g_scratch_cap         = 0;

//--- Globals: metrics & separate latency histograms
CaptureMetrics g_metrics;
LatencyWindow  g_lat_scan_us;
LatencyWindow  g_lat_jitter_us;
LatencyWindow  g_lat_transport_ms;
LatencyWindow  g_lat_live_capture_ms;
LatencyWindow  g_lat_recovery_ms;
LatencyWindow  g_lat_poll_lag_ms;
ulong          g_latest_acked_seq    = 0;
bool           g_backpressure_active = false;
int            g_pending_gap_frames  = 0;

//--- Globals: bounded outbound JSON data ring buffer (ticks + DOM)
string         g_ring_payload[];
ulong          g_ring_enqueued_ms[];
int            g_ring_sym_idx[];
ulong          g_ring_last_seq[];
long           g_ring_end_time_msc[];
int            g_ring_end_ms_count[];
int            g_ring_tick_count[];
bool           g_ring_is_recovery[];
int            g_ring_head           = 0;
int            g_ring_tail           = 0;
int            g_ring_size           = 0;
int            g_ring_capacity       = 16384;

//--- Globals: dedicated priority control lane (hello / catalog / heartbeat / gap / Pong / Close)
CtrlFrame      g_ctrl_queue[CTRL_RING_CAPACITY];
int            g_ctrl_head           = 0;
int            g_ctrl_tail           = 0;
int            g_ctrl_size           = 0;

//--- Globals: in-flight frame state (peek-before-pop for HIGH-08)
bool           g_inflight_active       = false;
bool           g_inflight_is_ctrl      = false;
bool           g_inflight_is_gap       = false;
int            g_inflight_sym_idx      = -1;
ulong          g_inflight_last_seq     = 0;
long           g_inflight_end_time_msc = 0;
int            g_inflight_end_ms_count = 0;
int            g_inflight_tick_count   = 0;
ulong          g_inflight_enqueued_ms  = 0;
bool           g_inflight_is_recovery  = false;

//--- Globals: non-blocking RFC 6455 WebSocket client state
int            g_socket                = INVALID_HANDLE;
ENUM_WS_STATE  g_ws_state              = WS_STATE_DISCONNECTED;
string         g_ws_client_key         = "";
string         g_ws_expected_accept    = "";
uchar          g_tx_buf[];
int            g_tx_len                = 0;
int            g_tx_offset             = 0;
uchar          g_rx_buf[];
int            g_rx_len                = 0;
uchar          g_rx_frag_buf[];
int            g_rx_frag_len           = 0;
uchar          g_rx_frag_opcode        = 0;
bool           g_rx_in_frag            = false;
ulong          g_reconnect_due_ms      = 0;
int            g_reconnect_backoff     = 500;
ulong          g_handshake_start_ms    = 0;
ulong          g_last_ipc_ok_utc_ms    = 0;
ulong          g_last_hb_ms            = 0;
ulong          g_last_rescan_ms        = 0;
ulong          g_last_ckpt_ms          = 0;
bool           g_hello_queued          = false;

//+------------------------------------------------------------------+
//| Utility: String trimming & UTF-8 conversion                       |
//+------------------------------------------------------------------+
string TrimCopy(const string s)
{
   string out = s;
   StringTrimLeft(out);
   StringTrimRight(out);
   return out;
}

int Utf8Encode(const string s, uchar &out[])
{
   int n = StringToCharArray(s, out, 0, -1, CP_UTF8);
   if(n <= 0)
   {
      ArrayResize(out, 0);
      return 0;
   }
   if(out[n - 1] == 0)
   {
      n--;
      ArrayResize(out, n);
   }
   return n;
}

string Utf8Decode(const uchar &buf[], const int start, const int count)
{
   if(count <= 0)
      return "";
   return CharArrayToString(buf, start, count, CP_UTF8);
}

ulong NowUtcMs()
{
   // v2.17: High-precision midpoint monotonic-to-UTC clock calibration.
   // Uses the midpoint of the tightest observed 1-second boundary transition
   // (shrinking calibration error from <=50ms down to ~2-5ms) and eliminates false negative capture lags.
   static bool  s_initialized    = false;
   static bool  s_tight_locked   = false;
   static ulong s_lock_window_ms = 1000;
   static ulong s_prev_sec       = 0;
   static ulong s_prev_tick_ms   = 0;
   static long  s_utc_offset     = 0;
   static ulong s_last_ret_ms    = 0;

   ulong gmt_sec = (ulong)TimeGMT();
   ulong tick_ms = GetTickCount64();

   if(!s_initialized)
   {
      s_initialized    = true;
      s_prev_sec       = gmt_sec;
      s_prev_tick_ms   = tick_ms;
      s_lock_window_ms = 1000;
      s_utc_offset     = (long)(gmt_sec * 1000) - (long)tick_ms;
      s_last_ret_ms    = (ulong)((long)tick_ms + s_utc_offset);
      return s_last_ret_ms;
   }

   // Detect a 1-second boundary transition and lock using interval midpoint
   if(gmt_sec == s_prev_sec + 1 && tick_ms >= s_prev_tick_ms)
   {
      ulong win_ms = tick_ms - s_prev_tick_ms;
      if(win_ms <= 50 && (!s_tight_locked || win_ms <= s_lock_window_ms || win_ms <= 15))
      {
         ulong mid_tick = s_prev_tick_ms + (win_ms / 2);
         long  cand_off = (long)(gmt_sec * 1000) - (long)mid_tick;
         if(!s_tight_locked || win_ms < s_lock_window_ms)
         {
            s_utc_offset     = cand_off;
            s_lock_window_ms = win_ms;
            s_tight_locked   = true;
         }
         else
         {
            // Light integer smoothing (75% old + 25% new) to prevent jitter jumps
            s_utc_offset = (s_utc_offset * 3 + cand_off) / 4;
         }
      }
   }
   else if(!s_tight_locked && gmt_sec > s_prev_sec)
   {
      // Coarse re-anchor until first tight boundary lock
      long est_ms = (long)tick_ms + s_utc_offset;
      long sec_lo = (long)(gmt_sec * 1000);
      if(est_ms < sec_lo || est_ms > sec_lo + 1100)
         s_utc_offset = sec_lo - (long)tick_ms;
   }
   else
   {
      // Guard against NTP step / Wine host suspend (> 1500 ms divergence from TimeGMT)
      long est_ms = (long)tick_ms + s_utc_offset;
      long sec_lo = (long)(gmt_sec * 1000);
      if(est_ms < sec_lo - 500 || est_ms > sec_lo + 1500)
      {
         s_utc_offset     = sec_lo - (long)tick_ms;
         s_tight_locked   = false;
         s_lock_window_ms = 1000;
      }
   }

   s_prev_sec     = gmt_sec;
   s_prev_tick_ms = tick_ms;

   long raw_utc = (long)tick_ms + s_utc_offset;
   if(raw_utc < 0)
      raw_utc = (long)(gmt_sec * 1000);
   ulong ret_ms = (ulong)raw_utc;
   if(ret_ms < s_last_ret_ms && (s_last_ret_ms - ret_ms) < 2000)
      ret_ms = s_last_ret_ms;
   s_last_ret_ms = ret_ms;
   return ret_ms;
}

long BrokerTzOffsetMs()
{
   // Quantize (TimeTradeServer() - TimeGMT()) to 15-minute (900s) timezone increments
   // so MqlTick.time_msc (broker server time) is converted to UTC for latency telemetry ONLY
   // (original tick timestamps emitted in FormatTickEventV2 are NEVER modified).
   long srv_sec = (long)TimeTradeServer();
   long gmt_sec = (long)TimeGMT();
   if(srv_sec <= 0 || gmt_sec <= 0)
      return 0;
   long diff_sec = srv_sec - gmt_sec;
   if(diff_sec > 50400 || diff_sec < -50400)
      return 0;
   long q_15m = (long)MathRound((double)diff_sec / 900.0);
   return q_15m * 900000;
}

void EnsureScratchCapacity(const int needed)
{
   if(needed <= g_scratch_cap)
      return;
   int new_cap = MathMax(512, needed);
   ArrayResize(g_scratch_same_idx, new_cap);
   ArrayResize(g_scratch_newer_idx, new_cap);
   ArrayResize(g_scratch_accept_idx, new_cap);
   g_scratch_cap = new_cap;
}

//+------------------------------------------------------------------+
//| Helper: 100% Python V2 identical instrument_id builder            |
//| Matches mt5_feeder/symbols.py::make_instrument_id                 |
//+------------------------------------------------------------------+
string MakeInstrumentId(const string provider_id,
                        const string server_id,
                        const string account_type,
                        const string broker_symbol)
{
   string prov = TrimCopy(provider_id);
   if(StringLen(prov) == 0)
      prov = "mt5_exness";
   string srv = TrimCopy(server_id);
   if(StringLen(srv) == 0)
      srv = "default";
   string acct = TrimCopy(account_type);
   if(StringLen(acct) == 0)
      acct = "standard";
   string sym = TrimCopy(broker_symbol);
   return prov + ":" + srv + ":" + acct + ":" + sym;
}

//+------------------------------------------------------------------+
//| Helper: Canonical alias lookup (USD vs USDT vs USDC separated)    |
//+------------------------------------------------------------------+
string CanonicalAliasLookup(const string up)
{
   if(up == "USTEC" || up == "NAS100" || up == "US100" || up == "NDX" || up == "USTECH" || up == "USTECH100") return "USTEC";
   if(up == "US500" || up == "SPX500" || up == "SP500" || up == "SPX" || up == "USA500") return "US500";
   if(up == "US30"  || up == "DJ30"   || up == "WS30"  || up == "DJI" || up == "USA30") return "US30";
   if(up == "DE40"  || up == "DE30"   || up == "GER40" || up == "GER30" || up == "DAX40" || up == "DAX") return "DE40";
   if(up == "UK100" || up == "FTSE100"|| up == "FTSE") return "UK100";
   if(up == "DXY"   || up == "USDX") return "DXY";
   if(up == "USOIL" || up == "WTI"    || up == "XTIUSD"|| up == "USCRUDE" || up == "CL") return "USOIL";
   if(up == "UKOIL" || up == "BRENT"  || up == "XBRUSD"|| up == "UKBRENT") return "UKOIL";
   if(up == "NGAS"  || up == "XNGUSD" || up == "NATGAS") return "NGAS";
   if(up == "XAUUSD"|| up == "GOLD"   || up == "XAU") return "XAUUSD";
   if(up == "XAGUSD"|| up == "SILVER" || up == "XAG") return "XAGUSD";
   if(up == "BTCUSD"  || up == "XBTUSD")  return "BTCUSD";
   if(up == "BTCUSDT" || up == "XBTUSDT") return "BTCUSDT";
   if(up == "BTCUSDC" || up == "XBTUSDC") return "BTCUSDC";
   if(up == "ETHUSD"  || up == "ETHUSDT" || up == "ETHUSDC") return up;
   if(up == "SOLUSD"  || up == "SOLUSDT" || up == "SOLUSDC") return up;
   if(up == "BNBUSD"  || up == "BNBUSDT" || up == "BNBUSDC") return up;
   if(up == "XRPUSD"  || up == "XRPUSDT" || up == "XRPUSDC") return up;
   if(up == "ADAUSD"  || up == "ADAUSDT" || up == "ADAUSDC") return up;
   if(up == "DOGEUSD" || up == "DOGEUSDT"|| up == "DOGEUSDC") return up;
   if(up == "LTCUSD"  || up == "LTCUSDT" || up == "LTCUSDC") return up;
   if(up == "TONUSD"  || up == "TONUSDT" || up == "TONUSDC") return up;
   if(up == "AVAXUSD" || up == "AVAXUSDT"|| up == "AVAXUSDC") return up;
   if(up == "LINKUSD" || up == "LINKUSDT"|| up == "LINKUSDC") return up;
   if(up == "DOTUSD"  || up == "DOTUSDT" || up == "DOTUSDC") return up;
   if(up == "SUIUSD"  || up == "SUIUSDT" || up == "SUIUSDC") return up;
   return "";
}

bool IsKnownForexBase(const string up)
{
   return (up == "EURUSD" || up == "GBPUSD" || up == "USDJPY" || up == "USDCHF" ||
           up == "USDCAD" || up == "AUDUSD" || up == "NZDUSD" || up == "EURJPY" ||
           up == "GBPJPY" || up == "AUDJPY" || up == "EURGBP" || up == "EURAUD" ||
           up == "EURCHF" || up == "CADJPY" || up == "CHFJPY" || up == "GBPAUD" ||
           up == "GBPCAD" || up == "GBPCHF" || up == "EURCAD" || up == "EURNZD");
}

bool IsAlnumString(const string s)
{
   int n = StringLen(s);
   if(n == 0) return false;
   for(int i = 0; i < n; i++)
   {
      ushort ch = StringGetCharacter(s, i);
      bool ok = ((ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z'));
      if(!ok) return false;
   }
   return true;
}

string NormalizeCanonicalSymbol(const string raw)
{
   string s = TrimCopy(raw);
   int slen = StringLen(s);
   if(slen == 0) return "";

   if(slen >= 5)
   {
      ushort last_ch = StringGetCharacter(s, slen - 1);
      if(last_ch >= 'a' && last_ch <= 'z')
      {
         string last_s = StringSubstr(s, slen - 1, 1);
         string stem = StringSubstr(s, 0, slen - 1);
         if(IsAlnumString(stem))
         {
            for(int i = 0; i < g_strip_suffix_cnt; i++)
            {
               if(StringLen(g_strip_suffixes[i]) == 1)
               {
                  string low_suf = g_strip_suffixes[i];
                  StringToLower(low_suf);
                  if(last_s == low_suf)
                  {
                     s = stem;
                     break;
                  }
               }
            }
         }
      }
   }

   string up = s;
   StringToUpper(up);
   StringReplace(up, " ", "");

   string mapped = CanonicalAliasLookup(up);
   if(StringLen(mapped) > 0) return mapped;

   while(StringLen(up) > 1 && StringGetCharacter(up, StringLen(up) - 1) == '#')
      up = StringSubstr(up, 0, StringLen(up) - 1);

   int dot_pos = StringFind(up, ".");
   if(dot_pos > 0 && (StringLen(up) - dot_pos - 1) >= 1 && (StringLen(up) - dot_pos - 1) <= 4)
      up = StringSubstr(up, 0, dot_pos);
   int und_pos = StringFind(up, "_");
   if(und_pos > 0 && (StringLen(up) - und_pos - 1) >= 1 && (StringLen(up) - und_pos - 1) <= 3)
      up = StringSubstr(up, 0, und_pos);

   mapped = CanonicalAliasLookup(up);
   if(StringLen(mapped) > 0) return mapped;

   string multi[6] = {"MICRO", "ZERO", "CENT", "PRO", "RAW", "ECN"};
   for(int i = 0; i < 6; i++)
   {
      int mlen = StringLen(multi[i]);
      if(StringLen(up) - mlen >= 3 && StringSubstr(up, StringLen(up) - mlen) == multi[i])
      {
         string cand = StringSubstr(up, 0, StringLen(up) - mlen);
         string cm = CanonicalAliasLookup(cand);
         return (StringLen(cm) > 0) ? cm : cand;
      }
   }

   if(StringLen(up) >= 4)
   {
      ushort uch = StringGetCharacter(up, StringLen(up) - 1);
      if(uch == 'M' || uch == 'C' || uch == 'Z')
      {
         string stem = StringSubstr(up, 0, StringLen(up) - 1);
         string sm = CanonicalAliasLookup(stem);
         if(StringLen(sm) > 0) return sm;
         if(IsKnownForexBase(stem)) return stem;
      }
   }

   return up;
}

string InferAssetClassFromPath(const string raw_path)
{
   string p = TrimCopy(raw_path);
   if(StringLen(p) == 0) return "";
   int sep = StringFind(p, "\\");
   if(sep < 0) sep = StringFind(p, "/");
   string head = (sep >= 0) ? StringSubstr(p, 0, sep) : p;
   head = TrimCopy(head);
   StringToLower(head);
   if(StringLen(head) == 0) return "";
   if(StringFind(head, "forex") >= 0 || StringFind(head, "fx") >= 0) return "forex";
   if(StringFind(head, "metal") >= 0) return "metal";
   if(StringFind(head, "crypto") >= 0) return "crypto";
   if(StringFind(head, "ind") >= 0) return "index";
   if(StringFind(head, "energ") >= 0 || StringFind(head, "oil") >= 0 || StringFind(head, "commod") >= 0) return "commodity";
   if(StringFind(head, "stock") >= 0 || StringFind(head, "equit") >= 0 || StringFind(head, "share") >= 0) return "equity";
   return head;
}

//+------------------------------------------------------------------+
//| Latency Window (p50 / p95 / p99 / p99.9 / max)                    |
//+------------------------------------------------------------------+
void LatencyReset(LatencyWindow &w)
{
   w.write_idx          = 0;
   w.count              = 0;
   w.total_observations = 0;
   w.min_val            = 0.0;
   w.max_val            = 0.0;
   w.has_vals           = false;
}

void LatencyObserve(LatencyWindow &w, const double val)
{
   if(!MathIsValidNumber(val))
      return;
   w.samples[w.write_idx] = val;
   w.write_idx = (w.write_idx + 1) % LATENCY_WINDOW_SIZE;
   if(w.count < LATENCY_WINDOW_SIZE)
      w.count++;
   w.total_observations++;
   if(!w.has_vals)
   {
      w.min_val  = val;
      w.max_val  = val;
      w.has_vals = true;
   }
   else
   {
      if(val < w.min_val) w.min_val = val;
      if(val > w.max_val) w.max_val = val;
   }
}

double LatencyPercentile(const double &sorted[], const int n, const double pct)
{
   if(n <= 0) return 0.0;
   int idx = (int)MathCeil((pct / 100.0) * (double)n) - 1;
   if(idx < 0) idx = 0;
   if(idx >= n) idx = n - 1;
   return sorted[idx];
}

string LatencySummaryJson(const LatencyWindow &w)
{
   if(w.count <= 0 || !w.has_vals)
      return "{\"count\":0,\"window_samples\":0,\"min\":null,\"p50\":null,\"p95\":null,\"p99\":null,\"p99_9\":null,\"max\":null}";

   double tmp[];
   ArrayResize(tmp, w.count);
   for(int i = 0; i < w.count; i++)
      tmp[i] = w.samples[i];
   ArraySort(tmp);

   double p50  = LatencyPercentile(tmp, w.count, 50.0);
   double p95  = LatencyPercentile(tmp, w.count, 95.0);
   double p99  = LatencyPercentile(tmp, w.count, 99.0);
   double p999 = LatencyPercentile(tmp, w.count, 99.9);

   return StringFormat(
      "{\"count\":%I64u,\"window_samples\":%d,\"min\":%.3f,\"p50\":%.3f,\"p95\":%.3f,\"p99\":%.3f,\"p99_9\":%.3f,\"max\":%.3f}",
      w.total_observations, w.count, w.min_val, p50, p95, p99, p999, w.max_val
   );
}

//+------------------------------------------------------------------+
//| JSON Formatting & Parsing Helpers                                 |
//+------------------------------------------------------------------+
string JsonEscape(const string s)
{
   string out = s;
   StringReplace(out, "\\", "\\\\");
   StringReplace(out, "\"", "\\\"");
   StringReplace(out, "\r", "\\r");
   StringReplace(out, "\n", "\\n");
   StringReplace(out, "\t", "\\t");
   return out;
}

string JsonDoubleOrNull(const double val, const int digits, const bool allow_zero = false)
{
   if(!MathIsValidNumber(val))
      return "null";
   if(!allow_zero && val <= 0.0)
      return "null";
   return DoubleToString(val, MathMax(0, MathMin(10, digits)));
}

string JsonStringOrNull(const string s)
{
   if(StringLen(s) == 0)
      return "null";
   return "\"" + JsonEscape(s) + "\"";
}

bool JsonExtractString(const string &json, const string key, string &out_val)
{
   string pat = "\"" + key + "\"";
   int pos = StringFind(json, pat);
   if(pos < 0) return false;
   int colon = StringFind(json, ":", pos + StringLen(pat));
   if(colon < 0) return false;
   int i = colon + 1;
   int n = StringLen(json);
   while(i < n && (StringGetCharacter(json, i) == ' ' || StringGetCharacter(json, i) == '\t'))
      i++;
   if(i >= n || StringGetCharacter(json, i) != '"')
      return false;
   i++;
   string acc = "";
   while(i < n)
   {
      ushort ch = StringGetCharacter(json, i);
      if(ch == '\\' && i + 1 < n)
      {
         acc += StringSubstr(json, i + 1, 1);
         i += 2;
         continue;
      }
      if(ch == '"')
      {
         out_val = acc;
         return true;
      }
      acc += StringSubstr(json, i, 1);
      i++;
   }
   return false;
}

bool JsonExtractUlong(const string &json, const string key, ulong &out_val)
{
   string pat = "\"" + key + "\"";
   int pos = StringFind(json, pat);
   if(pos < 0) return false;
   int colon = StringFind(json, ":", pos + StringLen(pat));
   if(colon < 0) return false;
   int i = colon + 1;
   int n = StringLen(json);
   while(i < n && (StringGetCharacter(json, i) == ' ' || StringGetCharacter(json, i) == '\t'))
      i++;
   int start = i;
   while(i < n)
   {
      ushort ch = StringGetCharacter(json, i);
      if(ch >= '0' && ch <= '9')
         i++;
      else
         break;
   }
   if(i == start) return false;
   out_val = (ulong)StringToInteger(StringSubstr(json, start, i - start));
   return true;
}

//+------------------------------------------------------------------+
//| Load Local Auth Token (input or MQL5/Files/<InpAuthTokenFile>)    |
//+------------------------------------------------------------------+
string LoadAuthToken()
{
   string tok = TrimCopy(InpAuthToken);
   if(StringLen(tok) > 0)
      return tok;
   string fname = TrimCopy(InpAuthTokenFile);
   if(StringLen(fname) == 0)
      return "";
   int fh = FileOpen(fname, FILE_READ | FILE_TXT | FILE_ANSI);
   if(fh == INVALID_HANDLE)
      return "";
   string line = "";
   if(!FileIsEnding(fh))
      line = FileReadString(fh);
   FileClose(fh);
   return TrimCopy(line);
}

string BuildStreamEpoch()
{
   string tag = InpShadowMode ? "mql5-shadow" : "mql5-native";
   return StringFormat("%s-%I64d-%I64u", tag, (long)TimeGMT(), GetMicrosecondCount());
}

int FindCursorByInstrumentId(const string inst_id)
{
   for(int i = 0; i < g_symbol_count; i++)
   {
      if(g_cursors[i].instrument_id == inst_id)
         return i;
   }
   return -1;
}

int FindCursorByBrokerSymbol(const string sym)
{
   for(int i = 0; i < g_symbol_count; i++)
   {
      if(g_cursors[i].broker_symbol == sym)
         return i;
   }
   return -1;
}

int FindCursorByCanonicalOrRaw(const string target)
{
   int idx = FindCursorByInstrumentId(target);
   if(idx >= 0) return idx;
   idx = FindCursorByBrokerSymbol(target);
   if(idx >= 0) return idx;
   string canon = NormalizeCanonicalSymbol(target);
   for(int i = 0; i < g_symbol_count; i++)
   {
      if(g_cursors[i].canonical_symbol == canon)
         return i;
   }
   return -1;
}

//+------------------------------------------------------------------+
//| Backpressure Hysteresis (HIGH-05: High / Low Watermarks)          |
//+------------------------------------------------------------------+
void UpdateBackpressureState()
{
   int high_pct = MathMax(30, MathMin(95, InpBackpressureHighPct));
   int low_pct  = MathMax(10, MathMin(high_pct - 5, InpBackpressureLowPct));
   int util_pct = (g_ring_capacity > 0) ? (int)(((long)g_ring_size * 100) / (long)g_ring_capacity) : 100;

   if(!g_backpressure_active && util_pct >= high_pct)
   {
      g_backpressure_active = true;
      g_metrics.backpressure_episodes++;
   }
   else if(g_backpressure_active && util_pct <= low_pct)
   {
      g_backpressure_active = false;
   }
}

bool RingHasRecoveryCapacity()
{
   int ceil_pct = MathMax(20, MathMin(85, InpRecoveryCeilingPct));
   int util_pct = (g_ring_capacity > 0) ? (int)(((long)g_ring_size * 100) / (long)g_ring_capacity) : 100;
   return (util_pct < ceil_pct);
}

//+------------------------------------------------------------------+
//| v2.19 Bounded Retransmission Buffer (original frames until ACK)   |
//| Unacked tick_batch frames are retained verbatim (same seq, same   |
//| timestamps, same payload). RESUME replays them; it NEVER assigns  |
//| new seq. Unacked entries are never overwritten: when full, new    |
//| live tick_batch frames stay in the outbound ring (backpressure).  |
//+------------------------------------------------------------------+
string         g_rtx_payload[];
int            g_rtx_sym_idx[];
ulong          g_rtx_first_seq[];
ulong          g_rtx_last_seq[];
int            g_rtx_tick_count[];
ulong          g_rtx_sent_ms[];
bool           g_rtx_replay[];
bool           g_rtx_acked[];
int            g_rtx_head          = 0;
int            g_rtx_count         = 0;
int            g_rtx_capacity      = 0;
int            g_rtx_replay_pending = 0;
int            g_rtx_replay_scan   = 0;
int            g_live_since_replay = 0;
bool           g_rtx_replay_first  = false; // after (re)connect: oldest originals go out before newer live frames
int            g_inflight_rtx_pos  = -1;   // physical slot of an in-flight RTX replay frame (-1 = live frame)
ulong          g_rtx_replayed_frames = 0;
ulong          g_rtx_dedup_skipped   = 0;

bool RtxStore(const string &payload, const int sym_idx, const ulong last_seq, const int tick_count)
{
   if(g_rtx_capacity <= 0 || g_rtx_count >= g_rtx_capacity)
      return false; // never overwrite an unacked frame
   int slot = (g_rtx_head + g_rtx_count) % g_rtx_capacity;
   g_rtx_payload[slot]    = payload;
   g_rtx_sym_idx[slot]    = sym_idx;
   g_rtx_last_seq[slot]   = last_seq;
   g_rtx_tick_count[slot] = tick_count;
   g_rtx_first_seq[slot]  = (last_seq + 1 > (ulong)MathMax(1, tick_count)) ? (last_seq - (ulong)MathMax(1, tick_count) + 1) : 1;
   g_rtx_sent_ms[slot]    = GetTickCount64();
   g_rtx_replay[slot]     = false;
   g_rtx_acked[slot]      = false;
   g_rtx_count++;
   return true;
}

void RtxAdvanceHead()
{
   while(g_rtx_count > 0 && g_rtx_acked[g_rtx_head])
   {
      if(g_rtx_replay[g_rtx_head])
      {
         g_rtx_replay[g_rtx_head] = false;
         if(g_rtx_replay_pending > 0) g_rtx_replay_pending--;
      }
      // never free the slot currently being transmitted
      if(g_inflight_rtx_pos == g_rtx_head)
         break;
      g_rtx_payload[g_rtx_head] = "";
      g_rtx_head = (g_rtx_head + 1) % g_rtx_capacity;
      g_rtx_count--;
      if(g_rtx_replay_scan > 0) g_rtx_replay_scan--;
   }
   if(g_rtx_count == 0)
   {
      g_rtx_replay_scan = 0;
      g_rtx_replay_pending = 0;
   }
}

void RtxPruneAcked(const int idx, const ulong ack_seq)
{
   for(int k = 0; k < g_rtx_count; k++)
   {
      int slot = (g_rtx_head + k) % g_rtx_capacity;
      if(!g_rtx_acked[slot] && g_rtx_sym_idx[slot] == idx && g_rtx_last_seq[slot] <= ack_seq)
      {
         g_rtx_acked[slot] = true;
         if(g_rtx_replay[slot])
         {
            g_rtx_replay[slot] = false;
            if(g_rtx_replay_pending > 0) g_rtx_replay_pending--;
         }
      }
   }
   RtxAdvanceHead();
}

// Mark unacked frames of `idx` with last_seq > after_seq for replay. Returns number newly marked.
// Frames sent/replayed within InpRtxMinResendMs are skipped (RESUME dedup: no storm, no double recovery).
int RtxScheduleReplay(const int idx, const ulong after_seq, const bool all_symbols)
{
   int marked = 0;
   ulong now_ms = GetTickCount64();
   ulong min_gap = (ulong)MathMax(0, InpRtxMinResendMs);
   for(int k = 0; k < g_rtx_count; k++)
   {
      int slot = (g_rtx_head + k) % g_rtx_capacity;
      if(g_rtx_acked[slot])
         continue;
      if(!all_symbols && (g_rtx_sym_idx[slot] != idx || g_rtx_last_seq[slot] <= after_seq))
         continue;
      if(g_rtx_replay[slot])
         continue;
      if(slot == g_inflight_rtx_pos)
         continue;
      if(!all_symbols && now_ms - g_rtx_sent_ms[slot] < min_gap)
      {
         g_rtx_dedup_skipped++;
         continue;
      }
      g_rtx_replay[slot] = true;
      g_rtx_replay_pending++;
      marked++;
   }
   if(marked > 0)
      g_rtx_replay_scan = 0;
   return marked;
}

// Lowest first_seq retained for `idx` (0 if none): used to detect ranges that are no longer buffered.
ulong RtxLowestSeq(const int idx)
{
   for(int k = 0; k < g_rtx_count; k++)
   {
      int slot = (g_rtx_head + k) % g_rtx_capacity;
      if(!g_rtx_acked[slot] && g_rtx_sym_idx[slot] == idx)
         return g_rtx_first_seq[slot];
   }
   return 0;
}

// Next marked frame in original physical order (preserves per-symbol seq order). Returns slot or -1.
int RtxNextReplaySlot()
{
   if(g_rtx_replay_pending <= 0)
      return -1;
   while(g_rtx_replay_scan < g_rtx_count)
   {
      int slot = (g_rtx_head + g_rtx_replay_scan) % g_rtx_capacity;
      g_rtx_replay_scan++;
      if(g_rtx_replay[slot] && !g_rtx_acked[slot])
         return slot;
   }
   return -1;
}

// Attach top-level `"is_retransmit":true` to an RTX replay envelope WITHOUT altering
// original event identity, seq, first_seq, timestamps, or tick payload.
string RtxBuildReplayPayload(const string &orig_payload)
{
   int n = StringLen(orig_payload);
   if(n <= 2 || StringGetCharacter(orig_payload, 0) != '{')
      return orig_payload;
   if(StringFind(orig_payload, "\"is_retransmit\":") >= 0)
      return orig_payload;
   return "{\"is_retransmit\":true," + StringSubstr(orig_payload, 1);
}

//+------------------------------------------------------------------+
//| Per-Symbol Transmitted Batch History (Exact ACK Watermarks)       |
//+------------------------------------------------------------------+
void RecordTransmittedBatch(const int idx,
                            const ulong end_seq,
                            const long end_time_msc,
                            const int end_ms_count)
{
   if(idx < 0 || idx >= g_symbol_count || end_seq == 0)
      return;
   if(end_seq > g_cursors[idx].transmitted_seq)
   {
      g_cursors[idx].transmitted_seq      = end_seq;
      g_cursors[idx].transmitted_time_msc = end_time_msc;
   }
   int slot = (g_cursors[idx].ub_head + g_cursors[idx].ub_count) % UNACKED_BATCH_HIST;
   if(g_cursors[idx].ub_count >= UNACKED_BATCH_HIST)
   {
      g_cursors[idx].ub_head = (g_cursors[idx].ub_head + 1) % UNACKED_BATCH_HIST;
   }
   else
   {
      g_cursors[idx].ub_count++;
   }
   g_cursors[idx].ub_seq[slot]      = end_seq;
   g_cursors[idx].ub_time_msc[slot] = end_time_msc;
   g_cursors[idx].ub_ms_count[slot] = end_ms_count;
}

void ApplyExactAckWatermark(const int idx, const ulong ack_seq)
{
   if(idx < 0 || idx >= g_symbol_count)
      return;
   if(ack_seq <= g_cursors[idx].acked_seq)
      return;

   g_metrics.ticks_acked += (ack_seq - g_cursors[idx].acked_seq);
   g_cursors[idx].acked_seq = ack_seq;
   RtxPruneAcked(idx, ack_seq);

   // Advance acked_time_msc ONLY to the exact timestamp of the highest transmitted batch <= ack_seq
   long matched_ms  = 0;
   int  matched_cnt = 0;
   int  consumed    = 0;
   for(int k = 0; k < g_cursors[idx].ub_count; k++)
   {
      int slot = (g_cursors[idx].ub_head + k) % UNACKED_BATCH_HIST;
      if(g_cursors[idx].ub_seq[slot] <= ack_seq)
      {
         matched_ms  = g_cursors[idx].ub_time_msc[slot];
         matched_cnt = g_cursors[idx].ub_ms_count[slot];
         consumed++;
      }
      else
      {
         break;
      }
   }
   if(consumed > 0)
   {
      g_cursors[idx].ub_head  = (g_cursors[idx].ub_head + consumed) % UNACKED_BATCH_HIST;
      g_cursors[idx].ub_count -= consumed;
      if(matched_ms > 0)
      {
         g_cursors[idx].acked_time_msc = matched_ms;
         g_cursors[idx].acked_ms_count = matched_cnt;
      }
   }
   g_checkpoint_dirty = true;
   g_metrics.frames_acked += (ulong)MathMax(1, consumed);
}

//+------------------------------------------------------------------+
//| Ring Buffer (RingPush / RingPeek / RingPop) & Priority Control    |
//+------------------------------------------------------------------+
bool RingPush(const string &json_frame,
              const int sym_idx = -1,
              const ulong last_seq = 0,
              const long end_time_msc = 0,
              const int end_ms_count = 0,
              const int tick_count = 0,
              const bool is_recovery = false)
{
   g_metrics.frames_attempted++;
   if(g_ring_size >= g_ring_capacity)
   {
      g_metrics.frames_dropped_overflow++;
      g_backpressure_active = true;
      return false;
   }
   g_ring_payload[g_ring_tail]      = json_frame;
   g_ring_enqueued_ms[g_ring_tail]  = NowUtcMs();
   g_ring_sym_idx[g_ring_tail]      = sym_idx;
   g_ring_last_seq[g_ring_tail]     = last_seq;
   g_ring_end_time_msc[g_ring_tail] = end_time_msc;
   g_ring_end_ms_count[g_ring_tail] = end_ms_count;
   g_ring_tick_count[g_ring_tail]   = tick_count;
   g_ring_is_recovery[g_ring_tail]  = is_recovery;
   g_ring_tail = (g_ring_tail + 1) % g_ring_capacity;
   g_ring_size++;
   g_metrics.frames_enqueued++;
   UpdateBackpressureState();
   return true;
}

bool RingPeek(string &out_frame,
              ulong &out_enqueued_ms,
              int &out_sym_idx,
              ulong &out_last_seq,
              long &out_end_time_msc,
              int &out_end_ms_count,
              int &out_tick_count,
              bool &out_is_recovery)
{
   if(g_ring_size <= 0)
      return false;
   out_frame        = g_ring_payload[g_ring_head];
   out_enqueued_ms  = g_ring_enqueued_ms[g_ring_head];
   out_sym_idx      = g_ring_sym_idx[g_ring_head];
   out_last_seq     = g_ring_last_seq[g_ring_head];
   out_end_time_msc = g_ring_end_time_msc[g_ring_head];
   out_end_ms_count = g_ring_end_ms_count[g_ring_head];
   out_tick_count   = g_ring_tick_count[g_ring_head];
   out_is_recovery  = g_ring_is_recovery[g_ring_head];
   return true;
}

bool RingPop(string &out_frame, ulong &out_enqueued_ms)
{
   if(g_ring_size <= 0)
      return false;
   out_frame       = g_ring_payload[g_ring_head];
   out_enqueued_ms = g_ring_enqueued_ms[g_ring_head];
   g_ring_payload[g_ring_head] = "";
   g_ring_head = (g_ring_head + 1) % g_ring_capacity;
   g_ring_size--;
   UpdateBackpressureState();
   return true;
}

ulong RingOldestAgeMs()
{
   if(g_ring_size <= 0)
      return 0;
   ulong now_ms = NowUtcMs();
   ulong enq_ms = g_ring_enqueued_ms[g_ring_head];
   return (now_ms > enq_ms) ? (now_ms - enq_ms) : 0;
}

bool CtrlEnqueue(const uchar opcode,
                 const uchar &payload[],
                 const bool is_gap = false,
                 const int gap_sym_idx = -1)
{
   // Reserve last 32 slots strictly for non-gap essential control messages (hello/catalog/Pong/Close/heartbeat)
   int limit = is_gap ? (CTRL_RING_CAPACITY - 32) : CTRL_RING_CAPACITY;
   if(g_ctrl_size >= limit)
   {
      if(is_gap)
         g_metrics.gaps_dropped++;
      return false;
   }
   if(is_gap && g_pending_gap_frames >= MAX_PENDING_GAPS)
   {
      g_metrics.gaps_dropped++;
      return false;
   }
   g_ctrl_queue[g_ctrl_tail].opcode      = opcode;
   g_ctrl_queue[g_ctrl_tail].is_gap      = is_gap;
   g_ctrl_queue[g_ctrl_tail].gap_sym_idx = gap_sym_idx;
   int plen = ArraySize(payload);
   ArrayResize(g_ctrl_queue[g_ctrl_tail].payload, plen);
   if(plen > 0)
      ArrayCopy(g_ctrl_queue[g_ctrl_tail].payload, payload, 0, 0, plen);
   g_ctrl_tail = (g_ctrl_tail + 1) % CTRL_RING_CAPACITY;
   g_ctrl_size++;
   if(is_gap)
   {
      g_pending_gap_frames++;
      g_metrics.gaps_enqueued++;
   }
   return true;
}

bool CtrlPeek(uchar &out_opcode, uchar &out_payload[], bool &out_is_gap, int &out_gap_sym_idx)
{
   if(g_ctrl_size <= 0)
      return false;
   out_opcode      = g_ctrl_queue[g_ctrl_head].opcode;
   out_is_gap      = g_ctrl_queue[g_ctrl_head].is_gap;
   out_gap_sym_idx = g_ctrl_queue[g_ctrl_head].gap_sym_idx;
   int plen = ArraySize(g_ctrl_queue[g_ctrl_head].payload);
   ArrayResize(out_payload, plen);
   if(plen > 0)
      ArrayCopy(out_payload, g_ctrl_queue[g_ctrl_head].payload, 0, 0, plen);
   return true;
}

bool CtrlPop()
{
   if(g_ctrl_size <= 0)
      return false;
   if(g_ctrl_queue[g_ctrl_head].is_gap && g_pending_gap_frames > 0)
      g_pending_gap_frames--;
   ArrayResize(g_ctrl_queue[g_ctrl_head].payload, 0);
   g_ctrl_queue[g_ctrl_head].is_gap      = false;
   g_ctrl_queue[g_ctrl_head].gap_sym_idx = -1;
   g_ctrl_head = (g_ctrl_head + 1) % CTRL_RING_CAPACITY;
   g_ctrl_size--;
   return true;
}

//+------------------------------------------------------------------+
//| Pure RFC 6455 WebSocket Framing (Client Masked + Server Decode)   |
//+------------------------------------------------------------------+
void GenerateRandomBytes(uchar &buf[], const int count)
{
   ArrayResize(buf, count);
   ulong seed = GetMicrosecondCount() ^ GetTickCount64();
   for(int i = 0; i < count; i++)
   {
      seed = seed * 6364136223846793005 + 1442695040888963407;
      buf[i] = (uchar)((seed >> 24) ^ (uint)MathRand());
   }
}

string ComputeWebSocketAccept(const string client_key)
{
   uchar src[];
   Utf8Encode(client_key + WS_GUID, src);
   uchar empty_key[];
   uchar sha1_hash[];
   if(CryptEncode(CRYPT_HASH_SHA1, src, empty_key, sha1_hash) <= 0)
      return "";
   uchar b64[];
   if(CryptEncode(CRYPT_BASE64, sha1_hash, empty_key, b64) <= 0)
      return "";
   return TrimCopy(Utf8Decode(b64, 0, ArraySize(b64)));
}

int WsBuildClientFrame(const uchar opcode, const uchar &payload[], uchar &out_frame[])
{
   int plen = ArraySize(payload);
   int header_len = 2;
   if(plen < 126)
      header_len = 2;
   else if(plen <= 65535)
      header_len = 4;
   else
      header_len = 10;

   int total_len = header_len + 4 + plen;
   ArrayResize(out_frame, total_len);

   out_frame[0] = (uchar)(0x80 | (opcode & 0x0F));
   if(plen < 126)
   {
      out_frame[1] = (uchar)(0x80 | plen);
   }
   else if(plen <= 65535)
   {
      out_frame[1] = (uchar)(0x80 | 126);
      out_frame[2] = (uchar)((plen >> 8) & 0xFF);
      out_frame[3] = (uchar)(plen & 0xFF);
   }
   else
   {
      out_frame[1] = (uchar)(0x80 | 127);
      ulong ulen = (ulong)plen;
      out_frame[2] = (uchar)((ulen >> 56) & 0xFF);
      out_frame[3] = (uchar)((ulen >> 48) & 0xFF);
      out_frame[4] = (uchar)((ulen >> 40) & 0xFF);
      out_frame[5] = (uchar)((ulen >> 32) & 0xFF);
      out_frame[6] = (uchar)((ulen >> 24) & 0xFF);
      out_frame[7] = (uchar)((ulen >> 16) & 0xFF);
      out_frame[8] = (uchar)((ulen >> 8)  & 0xFF);
      out_frame[9] = (uchar)(ulen & 0xFF);
   }

   uchar mask[4];
   GenerateRandomBytes(mask, 4);
   out_frame[header_len + 0] = mask[0];
   out_frame[header_len + 1] = mask[1];
   out_frame[header_len + 2] = mask[2];
   out_frame[header_len + 3] = mask[3];

   int data_off = header_len + 4;
   for(int i = 0; i < plen; i++)
      out_frame[data_off + i] = (uchar)(payload[i] ^ mask[i & 3]);

   return total_len;
}

//+------------------------------------------------------------------+
//| Non-blocking Socket Lifecycle & In-Flight Safe Partial Send       |
//+------------------------------------------------------------------+
void WsDisconnect(const bool schedule_backoff = true)
{
   if(g_socket != INVALID_HANDLE)
   {
      SocketClose(g_socket);
      g_socket = INVALID_HANDLE;
   }
   // HIGH-08: If a data frame was in-flight during partial send, it is STILL at g_ring_head!
   // Never pop it on disconnect; it will be cleanly resent after reconnect + handshake.
   if(g_inflight_active && !g_inflight_is_ctrl)
      g_metrics.inflight_requeued_on_disconnect++;

   g_inflight_active       = false;
   g_inflight_rtx_pos      = -1;
   g_inflight_is_ctrl      = false;
   g_inflight_is_gap       = false;
   g_inflight_sym_idx      = -1;
   g_inflight_last_seq     = 0;
   g_inflight_end_time_msc = 0;
   g_inflight_end_ms_count = 0;
   g_inflight_tick_count   = 0;

   g_ws_state      = WS_STATE_DISCONNECTED;
   g_tx_len        = 0;
   g_tx_offset     = 0;
   g_rx_len        = 0;
   g_rx_frag_len   = 0;
   g_rx_in_frag    = false;
   // Clear stale socket-scoped control queue (hello/catalog/Pong will be re-enqueued on open)
   g_ctrl_head          = 0;
   g_ctrl_tail          = 0;
   g_ctrl_size          = 0;
   g_pending_gap_frames = 0;
   g_hello_queued       = false;

   if(schedule_backoff)
   {
      g_reconnect_due_ms = GetTickCount64() + (ulong)g_reconnect_backoff;
      g_reconnect_backoff = MathMin(InpReconnectMaxMs, g_reconnect_backoff * 2);
      g_metrics.ws_reconnects++;
   }
}

void CompleteInflightFrame()
{
   if(!g_inflight_active)
      return;

   if(g_inflight_rtx_pos >= 0)
   {
      // v2.19: retransmitted ORIGINAL frame fully sent. No ring pop, no new seq, no RecordTransmittedBatch.
      int rpos = g_inflight_rtx_pos;
      g_inflight_rtx_pos = -1;
      g_rtx_sent_ms[rpos] = GetTickCount64();
      if(g_rtx_replay[rpos])
      {
         g_rtx_replay[rpos] = false;
         if(g_rtx_replay_pending > 0) g_rtx_replay_pending--;
      }
      g_rtx_replayed_frames++;
      g_inflight_active       = false;
      g_inflight_is_ctrl      = false;
      g_inflight_is_gap       = false;
      g_inflight_sym_idx      = -1;
      g_inflight_last_seq     = 0;
      g_inflight_end_time_msc = 0;
      g_inflight_end_ms_count = 0;
      g_inflight_tick_count   = 0;
      RtxAdvanceHead();
      return;
   }

   if(g_inflight_is_ctrl)
   {
      if(g_inflight_is_gap)
         g_metrics.gaps_sent++;
      CtrlPop();
   }
   else
   {
      string discarded = "";
      ulong  enq_ms    = 0;
      if(RingPop(discarded, enq_ms))
      {
         ulong now_ms = NowUtcMs();
         if(now_ms >= enq_ms)
            LatencyObserve(g_lat_transport_ms, (double)(now_ms - enq_ms));
         g_metrics.frames_transmitted++;
         g_metrics.ticks_transmitted += (ulong)MathMax(0, g_inflight_tick_count);
         g_metrics.rate_window_frames++;
         g_last_ipc_ok_utc_ms = now_ms;
         if(g_inflight_sym_idx >= 0 && g_inflight_last_seq > 0)
         {
            RtxStore(discarded, g_inflight_sym_idx, g_inflight_last_seq, g_inflight_tick_count);
            g_metrics.tick_batches_transmitted++;
            RecordTransmittedBatch(
               g_inflight_sym_idx,
               g_inflight_last_seq,
               g_inflight_end_time_msc,
               g_inflight_end_ms_count
            );
         }
         else
         {
            g_metrics.dom_frames_transmitted++;
         }
      }
   }

   g_inflight_active       = false;
   g_inflight_is_ctrl      = false;
   g_inflight_is_gap       = false;
   g_inflight_sym_idx      = -1;
   g_inflight_last_seq     = 0;
   g_inflight_end_time_msc = 0;
   g_inflight_end_ms_count = 0;
   g_inflight_tick_count   = 0;
}

bool WsFlushPartialTx()
{
   if(g_socket == INVALID_HANDLE)
      return false;
   if(g_tx_offset >= g_tx_len)
   {
      if(g_inflight_active)
         CompleteInflightFrame();
      return true;
   }
   if(!SocketIsConnected(g_socket))
   {
      WsDisconnect(true);
      return false;
   }
   if(!SocketIsWritable(g_socket))
      return false;

   int rem = g_tx_len - g_tx_offset;
   int chunk_len = MathMin(rem, MAX_TX_CHUNK_BYTES);
   uchar chunk[];
   ArrayResize(chunk, chunk_len);
   ArrayCopy(chunk, g_tx_buf, 0, g_tx_offset, chunk_len);

   ResetLastError();
   int sent = SocketSend(g_socket, chunk, chunk_len);
   if(sent > 0)
   {
      g_tx_offset += sent;
      if(g_tx_offset >= g_tx_len)
      {
         g_tx_len    = 0;
         g_tx_offset = 0;
         if(g_inflight_active)
            CompleteInflightFrame();
         return true;
      }
      return false; // Partial send — frame stays peeked at queue head until 100% sent
   }
   if(sent < 0)
   {
      int err = GetLastError();
      if(err != 0 && err != 5273)
         WsDisconnect(true);
   }
   return false;
}

void WsBeginConnect()
{
   static uint s_connect_failures = 0;

   if(g_ws_state != WS_STATE_DISCONNECTED)
      return;
   if(GetTickCount64() < g_reconnect_due_ms)
      return;

   ResetLastError();
   g_socket = SocketCreate();
   if(g_socket == INVALID_HANDLE)
   {
      int err = GetLastError();
      s_connect_failures++;
      if(s_connect_failures == 1 || (s_connect_failures % 10) == 0)
         PrintFormat("HuseynovlarFeedAdapter v2.19: SocketCreate failed err=%d attempts=%u (check Tools->Options->Expert Advisors->Allow WebRequest/loopback)", err, s_connect_failures);
      WsDisconnect(true);
      return;
   }

   ResetLastError();
   if(!SocketConnect(g_socket, InpBridgeHost, (uint)InpBridgePort, 250))
   {
      int err = GetLastError();
      s_connect_failures++;
      if(s_connect_failures == 1 || (s_connect_failures % 10) == 0)
         PrintFormat("HuseynovlarFeedAdapter v2.19: SocketConnect(%s:%d) failed err=%d attempts=%u", InpBridgeHost, InpBridgePort, err, s_connect_failures);
      WsDisconnect(true);
      return;
   }

   if(InpUseTLS)
   {
      ResetLastError();
      if(!SocketTlsHandshake(g_socket, InpBridgeHost))
      {
         int err = GetLastError();
         s_connect_failures++;
         if(s_connect_failures == 1 || (s_connect_failures % 10) == 0)
            PrintFormat("HuseynovlarFeedAdapter v2.19: SocketTlsHandshake(%s) failed err=%d attempts=%u", InpBridgeHost, err, s_connect_failures);
         WsDisconnect(true);
         return;
      }
   }

   if(s_connect_failures > 0)
   {
      PrintFormat("HuseynovlarFeedAdapter v2.19: TCP connected to %s:%d after %u failed attempts", InpBridgeHost, InpBridgePort, s_connect_failures);
      s_connect_failures = 0;
   }

   uchar rnd[16];
   GenerateRandomBytes(rnd, 16);
   uchar empty_key[];
   uchar key_b64[];
   CryptEncode(CRYPT_BASE64, rnd, empty_key, key_b64);
   g_ws_client_key      = TrimCopy(Utf8Decode(key_b64, 0, ArraySize(key_b64)));
   g_ws_expected_accept = ComputeWebSocketAccept(g_ws_client_key);

   string path = TrimCopy(InpBridgePath);
   if(StringLen(path) == 0 || StringGetCharacter(path, 0) != '/')
      path = "/" + path;

   string req = StringFormat(
      "GET %s HTTP/1.1\r\n"
      "Host: %s:%d\r\n"
      "Upgrade: websocket\r\n"
      "Connection: Upgrade\r\n"
      "Sec-WebSocket-Key: %s\r\n"
      "Sec-WebSocket-Version: 13\r\n",
      path,
      InpBridgeHost,
      InpBridgePort,
      g_ws_client_key
   );
   if(StringLen(g_auth_token) > 0 && StringLen(InpAuthHeaderName) > 0)
      req += StringFormat("%s: %s\r\n", TrimCopy(InpAuthHeaderName), g_auth_token);
   req += "\r\n";

   g_tx_len    = Utf8Encode(req, g_tx_buf);
   g_tx_offset = 0;
   g_rx_len    = 0;
   g_ws_state  = WS_STATE_HANDSHAKE_SENDING;
   g_handshake_start_ms = GetTickCount64();

   if(WsFlushPartialTx())
      g_ws_state = WS_STATE_HANDSHAKE_READING;
}

bool WsPollHandshakeRead()
{
   if(g_socket == INVALID_HANDLE || !SocketIsConnected(g_socket))
   {
      WsDisconnect(true);
      return false;
   }
   if(GetTickCount64() - g_handshake_start_ms > 5000)
   {
      WsDisconnect(true);
      return false;
   }

   uint avail = SocketIsReadable(g_socket);
   if(avail == 0)
      return false;

   int to_read = (int)MathMin((uint)16384, avail);
   uchar chunk[];
   ArrayResize(chunk, to_read);
   int got = SocketRead(g_socket, chunk, to_read, 1);
   if(got <= 0)
   {
      if(got < 0)
         WsDisconnect(true);
      return false;
   }

   int old_len = g_rx_len;
   ArrayResize(g_rx_buf, old_len + got);
   ArrayCopy(g_rx_buf, chunk, old_len, 0, got);
   g_rx_len += got;

   string resp_text = Utf8Decode(g_rx_buf, 0, g_rx_len);
   int hdr_end = StringFind(resp_text, "\r\n\r\n");
   if(hdr_end < 0)
   {
      if(g_rx_len > 16384)
         WsDisconnect(true);
      return false;
   }

   string hdr = StringSubstr(resp_text, 0, hdr_end);
   string hdr_low = hdr;
   StringToLower(hdr_low);

   if(StringFind(hdr, " 101 ") < 0 || StringFind(hdr_low, "upgrade: websocket") < 0)
   {
      WsDisconnect(true);
      return false;
   }

   if(StringLen(g_ws_expected_accept) > 0 && StringFind(hdr, g_ws_expected_accept) < 0)
   {
      WsDisconnect(true);
      return false;
   }

   int consumed = hdr_end + 4;
   int leftover = g_rx_len - consumed;
   if(leftover > 0)
   {
      for(int i = 0; i < leftover; i++)
         g_rx_buf[i] = g_rx_buf[consumed + i];
      ArrayResize(g_rx_buf, leftover);
      g_rx_len = leftover;
   }
   else
   {
      ArrayResize(g_rx_buf, 0);
      g_rx_len = 0;
   }

   g_ws_state           = WS_STATE_OPEN;
   g_reconnect_backoff  = InpReconnectBaseMs;
   g_last_ipc_ok_utc_ms = NowUtcMs();
   g_hello_queued       = false;
   return true;
}

//+------------------------------------------------------------------+
//| Gap State Machine (CRITICAL-03: Coalesced, Deduplicated, Ctrl)    |
//+------------------------------------------------------------------+
void OpenOrCoalesceGap(const int idx,
                       const string reason,
                       const bool recoverable,
                       const ulong from_seq,
                       const ulong to_seq,
                       const long from_ms,
                       const long to_ms,
                       const bool schedule_recovery)
{
   if(idx < 0 || idx >= g_symbol_count)
      return;

   if(g_cursors[idx].gap_state == GAP_STATE_NONE)
   {
      g_metrics.gaps_detected++;
      g_cursors[idx].gap_state              = GAP_STATE_OPEN_UNNOTIFIED;
      g_cursors[idx].gap_coalesced_from_ms  = from_ms;
      g_cursors[idx].gap_coalesced_to_ms    = to_ms;
      g_cursors[idx].gap_coalesced_from_seq = from_seq;
      g_cursors[idx].gap_coalesced_to_seq   = to_seq;
      g_cursors[idx].gap_coalesced_events   = 1;
      g_cursors[idx].rec_reason             = reason;
   }
   else
   {
      // Coalesce overlapping/repeated gap intervals instead of spawning a GAP storm
      g_metrics.gaps_coalesced++;
      g_cursors[idx].gap_coalesced_events++;
      if(from_ms > 0 && (g_cursors[idx].gap_coalesced_from_ms == 0 || from_ms < g_cursors[idx].gap_coalesced_from_ms))
         g_cursors[idx].gap_coalesced_from_ms = from_ms;
      if(to_ms > g_cursors[idx].gap_coalesced_to_ms)
         g_cursors[idx].gap_coalesced_to_ms = to_ms;
      if(from_seq > 0 && (g_cursors[idx].gap_coalesced_from_seq == 0 || from_seq < g_cursors[idx].gap_coalesced_from_seq))
         g_cursors[idx].gap_coalesced_from_seq = from_seq;
      if(to_seq > g_cursors[idx].gap_coalesced_to_seq)
         g_cursors[idx].gap_coalesced_to_seq = to_seq;
   }

   if(schedule_recovery && !g_cursors[idx].needs_gap_recovery)
   {
      long base_ms  = (from_ms > 0) ? from_ms : ((g_cursors[idx].acked_time_msc > 0) ? g_cursors[idx].acked_time_msc : g_cursors[idx].committed_time_msc);
      int  base_cnt = (base_ms == g_cursors[idx].acked_time_msc && g_cursors[idx].acked_time_msc > 0)
                      ? g_cursors[idx].acked_ms_count
                      : ((base_ms == g_cursors[idx].committed_time_msc) ? g_cursors[idx].committed_ms_count : 0);

      g_cursors[idx].needs_gap_recovery   = true;
      g_cursors[idx].rec_cursor_time_msc  = base_ms;
      g_cursors[idx].rec_scan_floor_msc   = base_ms;
      g_cursors[idx].rec_cursor_ms_count  = base_cnt;
      g_cursors[idx].rec_cursor_ms_hash   = (base_ms == g_cursors[idx].committed_time_msc)
                                            ? g_cursors[idx].committed_ms_hash
                                            : g_cursors[idx].acked_ms_hash;
      for(int k = 0; k < MathMin(base_cnt, MAX_SAME_MS_SIGS); k++)
      {
         g_cursors[idx].rec_cursor_ms_sigs[k] = (base_ms == g_cursors[idx].committed_time_msc)
                                                ? g_cursors[idx].committed_ms_sigs[k]
                                                : g_cursors[idx].acked_ms_sigs[k];
      }
      g_cursors[idx].rec_target_time_msc  = to_ms;
      g_cursors[idx].rec_from_seq         = from_seq;
   }

   // Rate-limited, deduplicated emission over the DEDICATED control lane (never tick ring!)
   ulong now_ms = GetTickCount64();
   // v2.15: emit ONCE per opened gap (retry only while the frame has not been enqueued). The old 5s
   // cooldown re-emitted the identical NOTIFIED/RECOVERING gap to the backend, inflating gap counters.
   bool may_emit = (g_cursors[idx].gap_state == GAP_STATE_OPEN_UNNOTIFIED);
   if(may_emit && g_ws_state == WS_STATE_OPEN)
   {
      string fseq_s = (g_cursors[idx].gap_coalesced_from_seq > 0) ? StringFormat("%I64u", g_cursors[idx].gap_coalesced_from_seq) : "null";
      string tseq_s = (g_cursors[idx].gap_coalesced_to_seq > 0)   ? StringFormat("%I64u", g_cursors[idx].gap_coalesced_to_seq)   : "null";
      string fms_s  = (g_cursors[idx].gap_coalesced_from_ms > 0)  ? StringFormat("%I64d", g_cursors[idx].gap_coalesced_from_ms)  : "null";
      string tms_s  = (g_cursors[idx].gap_coalesced_to_ms > 0)    ? StringFormat("%I64d", g_cursors[idx].gap_coalesced_to_ms)    : "null";

      string gap_json = StringFormat(
         "{\"type\":\"gap\",\"schema_version\":2,\"feed_id\":\"%s\","
         "\"stream_epoch\":\"%s\",\"instrument_id\":\"%s\","
         "\"from_seq\":%s,\"to_seq\":%s,"
         "\"from_source_time_ms\":%s,\"to_source_time_ms\":%s,"
         "\"reason\":\"%s\",\"recoverable\":%s,"
         "\"evidence\":{\"broker_symbol\":\"%s\",\"coalesced_events\":%I64u}}",
         g_feed_id_esc,
         g_stream_epoch_esc,
         g_cursors[idx].instrument_id_esc,
         fseq_s, tseq_s, fms_s, tms_s,
         JsonEscape(g_cursors[idx].rec_reason),
         recoverable ? "true" : "false",
         g_cursors[idx].broker_symbol_esc,
         g_cursors[idx].gap_coalesced_events
      );
      uchar gap_bytes[];
      Utf8Encode(gap_json, gap_bytes);
      if(CtrlEnqueue(0x1, gap_bytes, true, idx))
      {
         g_cursors[idx].gap_state           = g_cursors[idx].needs_gap_recovery ? GAP_STATE_RECOVERING : GAP_STATE_NOTIFIED;
         g_cursors[idx].gap_last_emitted_ms = now_ms;
      }
   }
}

void ClearGapState(const int idx)
{
   if(idx < 0 || idx >= g_symbol_count)
      return;
   g_cursors[idx].needs_gap_recovery     = false;
   g_cursors[idx].gap_state              = GAP_STATE_NONE;
   g_cursors[idx].rec_cursor_time_msc    = 0;
   g_cursors[idx].rec_scan_floor_msc     = 0;
   g_cursors[idx].rec_cursor_ms_count    = 0;
   g_cursors[idx].rec_cursor_ms_hash     = 0;
   g_cursors[idx].rec_target_time_msc    = 0;
   g_cursors[idx].rec_from_seq           = 0;
   g_cursors[idx].rec_reason             = "";
   g_cursors[idx].gap_coalesced_from_ms  = 0;
   g_cursors[idx].gap_coalesced_to_ms    = 0;
   g_cursors[idx].gap_coalesced_from_seq = 0;
   g_cursors[idx].gap_coalesced_to_seq   = 0;
   g_cursors[idx].gap_coalesced_events   = 0;
}

//+------------------------------------------------------------------+
//| Inbound Control Message Handler (hello_ack, ack, resume, dom)     |
//+------------------------------------------------------------------+
void HandleControlMessage(const string &text)
{
   g_last_ipc_ok_utc_ms = NowUtcMs();
   string msg_type = "";
   if(!JsonExtractString(text, "type", msg_type))
      return;

   if(msg_type == "ack")
   {
      string inst_id = "";
      ulong ack_seq  = 0;
      if(JsonExtractString(text, "instrument_id", inst_id) &&
         JsonExtractUlong(text, "highest_contiguous_durable_seq", ack_seq))
      {
         int idx = FindCursorByInstrumentId(inst_id);
         if(idx >= 0)
         {
            ApplyExactAckWatermark(idx, ack_seq);
            if(ack_seq > g_latest_acked_seq)
               g_latest_acked_seq = ack_seq;
            g_metrics.acks_received++;
         }
      }
      return;
   }

   if(msg_type == "resume")
   {
      g_metrics.resumes_received++;
      int pos = StringFind(text, "\"cursors\"");
      if(pos < 0) return;
      int cur_pos = pos;
      while(true)
      {
         int obj_start = StringFind(text, "{", cur_pos);
         if(obj_start < 0) break;
         int obj_end = StringFind(text, "}", obj_start);
         if(obj_end < 0) break;
         string sub = StringSubstr(text, obj_start, obj_end - obj_start + 1);
         string inst_id = "";
         ulong after_seq = 0;
         if(JsonExtractString(sub, "instrument_id", inst_id) &&
            JsonExtractUlong(sub, "after_seq", after_seq))
         {
            int idx = FindCursorByInstrumentId(inst_id);
            if(idx >= 0)
            {
               if(after_seq > g_cursors[idx].acked_seq)
                  ApplyExactAckWatermark(idx, after_seq);
               if(after_seq > g_cursors[idx].committed_seq)
                  g_cursors[idx].committed_seq = after_seq;
                if(after_seq < g_cursors[idx].transmitted_seq)
               {
                  // v2.19: replay ORIGINAL buffered frames (same seq/timestamps/payload). No re-capture,
                  // no new seq. Repeated RESUME for an already-scheduled/just-sent range is a no-op.
                  RtxScheduleReplay(idx, after_seq, false);
                  // Only a range that is no longer buffered (evicted before this build / checkpoint
                  // restart) falls back to a single coalesced gap recovery.
                  ulong low = RtxLowestSeq(idx);
                  ulong uncovered_hi = (low > 0) ? (low - 1) : g_cursors[idx].transmitted_seq;
                  if(uncovered_hi > after_seq)
                  {
                     long from_ms = (g_cursors[idx].acked_time_msc > 0)
                                    ? g_cursors[idx].acked_time_msc
                                    : g_cursors[idx].committed_time_msc;
                     OpenOrCoalesceGap(
                        idx,
                        "resume_gap_recovery",
                        true,
                        after_seq + 1,
                        uncovered_hi,
                        from_ms,
                        g_cursors[idx].committed_time_msc,
                        true
                     );
                  }
               }
            }
         }
         cur_pos = obj_end + 1;
      }
      return;
   }

   if(msg_type == "subscribe_dom" || msg_type == "unsubscribe_dom")
   {
      string sym = "";
      if(!JsonExtractString(text, "instrument_id", sym))
         JsonExtractString(text, "symbol", sym);
      int idx = FindCursorByCanonicalOrRaw(sym);
      if(idx >= 0)
      {
         if(msg_type == "subscribe_dom")
            SubscribeDomByIndex(idx);
         else
            UnsubscribeDomByIndex(idx);
      }
      return;
   }

   if(msg_type == "subscribe_active" || msg_type == "unsubscribe_active")
   {
      string sym = "";
      if(!JsonExtractString(text, "instrument_id", sym))
         JsonExtractString(text, "symbol", sym);
      int idx = FindCursorByCanonicalOrRaw(sym);
      if(idx >= 0)
      {
         bool pin = (msg_type == "subscribe_active");
         g_cursors[idx].pinned_active = pin;
         if(pin)
         {
            g_cursors[idx].is_active   = true;
            g_cursors[idx].sym_class   = SYM_CLASS_HOT;
            g_cursors[idx].next_due_ms = GetTickCount64();
         }
      }
      return;
   }

   if(msg_type == "active_subscriptions_sync")
   {
      int n = ArraySize(g_cursors);
      ulong now_ms = GetTickCount64();
      for(int i = 0; i < n; i++)
      {
         // Match either broker_symbol or instrument_id quoted inside JSON payload
         bool matched = (StringFind(text, "\"" + g_cursors[i].broker_symbol + "\"") >= 0) ||
                        (StringFind(text, "\"" + g_cursors[i].instrument_id + "\"") >= 0) ||
                        (StringFind(text, "\"" + g_cursors[i].canonical_symbol + "\"") >= 0);
         g_cursors[i].pinned_active = matched;
         if(matched)
         {
            g_cursors[i].is_active   = true;
            g_cursors[i].sym_class   = SYM_CLASS_HOT;
            g_cursors[i].next_due_ms = now_ms;
         }
      }
      return;
   }

   if(msg_type == "rpc_request")
   {
      string method = "";
      string inst_id = "";
      if(JsonExtractString(text, "method", method) && JsonExtractString(text, "instrument_id", inst_id))
      {
         int idx = FindCursorByCanonicalOrRaw(inst_id);
         if(idx >= 0)
         {
            if(method == "subscribe_dom")
               SubscribeDomByIndex(idx);
            else if(method == "unsubscribe_dom")
               UnsubscribeDomByIndex(idx);
         }
      }
   }
}

//+------------------------------------------------------------------+
//| Non-blocking RFC 6455 Frame Reader (Text, Ping->Pong, Close)      |
//+------------------------------------------------------------------+
void WsPollReadFrames()
{
   if(g_ws_state != WS_STATE_OPEN || g_socket == INVALID_HANDLE)
      return;
   if(!SocketIsConnected(g_socket))
   {
      WsDisconnect(true);
      return;
   }

   for(int reads = 0; reads < 8; reads++)
   {
      uint avail = SocketIsReadable(g_socket);
      if(avail == 0)
         break;
      int cap_rem = MAX_WS_FRAME_BYTES - g_rx_len;
      if(cap_rem <= 0)
      {
         WsDisconnect(true);
         return;
      }
      int to_read = (int)MathMin((uint)MathMin(cap_rem, 32768), avail);
      uchar chunk[];
      ArrayResize(chunk, to_read);
      ResetLastError();
      int got = SocketRead(g_socket, chunk, to_read, 1);
      if(got < 0)
      {
         int err = GetLastError();
         if(err == 0 || err == 5273)
            break;
         WsDisconnect(true);
         return;
      }
      if(got == 0)
         break;
      int old_len = g_rx_len;
      ArrayResize(g_rx_buf, old_len + got);
      ArrayCopy(g_rx_buf, chunk, old_len, 0, got);
      g_rx_len += got;
   }

   int cursor = 0;
   while(g_rx_len - cursor >= 2)
   {
      uchar b0 = g_rx_buf[cursor];
      uchar b1 = g_rx_buf[cursor + 1];
      bool  fin    = ((b0 & 0x80) != 0);
      uchar opcode = (uchar)(b0 & 0x0F);
      bool  masked = ((b1 & 0x80) != 0);
      ulong plen   = (ulong)(b1 & 0x7F);
      int   hdr    = 2;

      if(plen == 126)
      {
         if(g_rx_len - cursor < 4) break;
         plen = ((ulong)g_rx_buf[cursor + 2] << 8) | (ulong)g_rx_buf[cursor + 3];
         hdr = 4;
      }
      else if(plen == 127)
      {
         if(g_rx_len - cursor < 10) break;
         plen = 0;
         for(int k = 0; k < 8; k++)
            plen = (plen << 8) | (ulong)g_rx_buf[cursor + 2 + k];
         hdr = 10;
      }

      if(plen > (ulong)MAX_WS_FRAME_BYTES)
      {
         WsDisconnect(true);
         return;
      }

      int mask_off = cursor + hdr;
      if(masked) hdr += 4;

      if((ulong)(g_rx_len - cursor) < (ulong)hdr + plen)
         break;

      uchar payload[];
      int iplen = (int)plen;
      ArrayResize(payload, iplen);
      int data_off = cursor + hdr;
      if(iplen > 0)
      {
         if(masked)
         {
            for(int i = 0; i < iplen; i++)
               payload[i] = (uchar)(g_rx_buf[data_off + i] ^ g_rx_buf[mask_off + (i & 3)]);
         }
         else
         {
            ArrayCopy(payload, g_rx_buf, 0, data_off, iplen);
         }
      }

      cursor += hdr + iplen;

      if(opcode == 0x9) // Ping -> immediate Pong
      {
         g_metrics.ws_pings_received++;
         if(CtrlEnqueue(0xA, payload, false, -1))
            g_metrics.ws_pongs_sent++;
         continue;
      }
      if(opcode == 0xA)
      {
         g_last_ipc_ok_utc_ms = NowUtcMs();
         continue;
      }
      if(opcode == 0x8) // Close
      {
         uchar close_body[2] = {0x03, 0xE8};
         uchar close_frame[];
         int flen = WsBuildClientFrame(0x8, close_body, close_frame);
         if(SocketIsWritable(g_socket))
            SocketSend(g_socket, close_frame, flen);
         WsDisconnect(true);
         return;
      }

      if(opcode == 0x1 || opcode == 0x2)
      {
         if(fin)
         {
            if(opcode == 0x1)
            {
               string txt = Utf8Decode(payload, 0, iplen);
               HandleControlMessage(txt);
            }
         }
         else
         {
            g_rx_in_frag     = true;
            g_rx_frag_opcode = opcode;
            ArrayResize(g_rx_frag_buf, iplen);
            if(iplen > 0)
               ArrayCopy(g_rx_frag_buf, payload, 0, 0, iplen);
            g_rx_frag_len = iplen;
         }
      }
      else if(opcode == 0x0 && g_rx_in_frag)
      {
         if(g_rx_frag_len + iplen <= MAX_WS_FRAME_BYTES)
         {
            ArrayResize(g_rx_frag_buf, g_rx_frag_len + iplen);
            if(iplen > 0)
               ArrayCopy(g_rx_frag_buf, payload, g_rx_frag_len, 0, iplen);
            g_rx_frag_len += iplen;
         }
         if(fin)
         {
            if(g_rx_frag_opcode == 0x1)
            {
               string full_txt = Utf8Decode(g_rx_frag_buf, 0, g_rx_frag_len);
               HandleControlMessage(full_txt);
            }
            g_rx_in_frag  = false;
            g_rx_frag_len = 0;
            ArrayResize(g_rx_frag_buf, 0);
         }
      }
   }

   if(cursor > 0)
   {
      int rem = g_rx_len - cursor;
      if(rem > 0)
      {
         for(int i = 0; i < rem; i++)
            g_rx_buf[i] = g_rx_buf[cursor + i];
         ArrayResize(g_rx_buf, rem);
         g_rx_len = rem;
      }
      else
      {
         ArrayResize(g_rx_buf, 0);
         g_rx_len = 0;
      }
   }
}

//+------------------------------------------------------------------+
//| Protocol V2 Handshake Envelopes (hello + catalog_snapshot)        |
//+------------------------------------------------------------------+
void EnqueueHelloAndCatalog()
{
   string hello = StringFormat(
      "{\"type\":\"hello\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\","
      "\"capabilities\":[\"tick_batch\",\"catalog_snapshot\",\"dom_snapshot\",\"heartbeat\",\"ack\",\"resume\",\"gap\"],"
      "\"catalog_revision\":%d,\"implementation_version\":\"mql5-native-2.19.0\"}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      g_catalog_revision
   );
   uchar hello_bytes[];
   Utf8Encode(hello, hello_bytes);
   CtrlEnqueue(0x1, hello_bytes, false, -1);

   EnqueueCatalogSnapshot("");
   g_hello_queued = true;
   // v2.19: after (re)connect every unacked buffered ORIGINAL frame is eligible for retransmission once.
   // Bridge RESUME cursors then prune already-durable ranges via ACK and cannot re-trigger a second pass.
   if(RtxScheduleReplay(-1, 0, true) > 0)
      g_rtx_replay_first = true;
}

void EnqueueCatalogSnapshot(const string discovered_json)
{
   string entries_json = "";
   for(int i = 0; i < g_symbol_count; i++)
   {
      string entry = StringFormat(
         "{\"instrument_id\":\"%s\",\"provider_id\":\"%s\",\"broker_symbol\":\"%s\","
         "\"canonical_symbol\":\"%s\",\"server_id\":\"%s\",\"account_type\":\"%s\","
         "\"asset_class\":%s,\"digits\":%d,\"point\":%s,\"tick_size\":%s,"
         "\"contract_size\":%s,\"chart_mode\":%s,\"depth_available\":null,"
         "\"session_timezone\":null,\"subscription_delayed\":false,\"selected\":%s}",
         JsonEscape(g_cursors[i].instrument_id),
         JsonEscape(InpProviderId),
         JsonEscape(g_cursors[i].broker_symbol),
         JsonEscape(g_cursors[i].canonical_symbol),
         JsonEscape(g_effective_server),
         JsonEscape(g_effective_acct),
         JsonStringOrNull(g_cursors[i].asset_class),
         g_cursors[i].digits,
         JsonDoubleOrNull(g_cursors[i].point, 10, true),
         JsonDoubleOrNull(g_cursors[i].tick_size, 10, true),
         JsonDoubleOrNull(g_cursors[i].contract_size, 6, true),
         JsonStringOrNull(g_cursors[i].chart_mode),
         g_cursors[i].selected ? "true" : "false"
      );
      if(i > 0) entries_json += ",";
      entries_json += entry;
   }

   string collisions_json = "";
   int col_count = 0;
   bool visited[];
   ArrayResize(visited, g_symbol_count);
   ArrayInitialize(visited, false);

   for(int i = 0; i < g_symbol_count; i++)
   {
      if(visited[i]) continue;
      string canon = g_cursors[i].canonical_symbol;
      int grp_idx[];
      int grp_cnt = 0;
      for(int j = i; j < g_symbol_count; j++)
      {
         if(!visited[j] && g_cursors[j].canonical_symbol == canon)
         {
            visited[j] = true;
            ArrayResize(grp_idx, grp_cnt + 1);
            grp_idx[grp_cnt++] = j;
         }
      }
      if(grp_cnt > 1)
      {
         string bsyms = "";
         string iids  = "";
         string chosen = g_cursors[grp_idx[0]].broker_symbol;
         for(int k = 0; k < grp_cnt; k++)
         {
            int ci = grp_idx[k];
            if(k > 0) { bsyms += ","; iids += ","; }
            bsyms += "\"" + JsonEscape(g_cursors[ci].broker_symbol) + "\"";
            iids  += "\"" + JsonEscape(g_cursors[ci].instrument_id) + "\"";
            if(g_cursors[ci].broker_symbol == canon)
               chosen = g_cursors[ci].broker_symbol;
         }
         string col = StringFormat(
            "{\"canonical_symbol\":\"%s\",\"broker_symbols\":[%s],\"instrument_ids\":[%s],"
            "\"chosen_broker_symbol\":\"%s\",\"reason\":\"multiple_raw_symbols_same_canonical_alias\"}",
            JsonEscape(canon), bsyms, iids, JsonEscape(chosen)
         );
         if(col_count++ > 0) collisions_json += ",";
         collisions_json += col;
      }
   }

   string fails_json = "";
   for(int i = 0; i < g_sub_failure_cnt; i++)
   {
      if(i > 0) fails_json += ",";
      fails_json += "\"" + JsonEscape(g_sub_failures[i]) + "\"";
   }

   string snap = StringFormat(
      "{\"type\":\"catalog_snapshot\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"catalog_revision\":%d,"
      "\"entries\":[%s],\"collisions\":[%s],"
      "\"subscription_failures\":[%s],\"discovered_new_symbols\":[%s]}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      g_catalog_revision,
      entries_json,
      collisions_json,
      fails_json,
      discovered_json
   );

   // Always send catalog snapshots over the dedicated priority control lane
   uchar snap_bytes[];
   Utf8Encode(snap, snap_bytes);
   CtrlEnqueue(0x1, snap_bytes, false, -1);
}

//+------------------------------------------------------------------+
//| Bounded Transport Drain (Peek-Before-Pop In-Flight Safe, HIGH-08) |
//+------------------------------------------------------------------+
void DrainTransportBounded(const int budget_us_override = -1, const int max_frames_override = -1)
{
   ulong drain_start_us = GetMicrosecondCount();
   int budget_us  = (budget_us_override > 0) ? budget_us_override : InpDrainBudgetUs;
   int max_frames = (max_frames_override > 0) ? max_frames_override : InpDrainMaxFramesPerTick;

   if(g_ws_state == WS_STATE_DISCONNECTED)
   {
      WsBeginConnect();
      return;
   }
   if(g_ws_state == WS_STATE_HANDSHAKE_SENDING)
   {
      if(WsFlushPartialTx())
         g_ws_state = WS_STATE_HANDSHAKE_READING;
      return;
   }
   if(g_ws_state == WS_STATE_HANDSHAKE_READING)
   {
      if(!WsPollHandshakeRead())
         return;
   }

   // WS_STATE_OPEN
   if(!g_hello_queued)
      EnqueueHelloAndCatalog();

   // Read incoming ack / resume / ping / close frames first
   WsPollReadFrames();
   if(g_ws_state != WS_STATE_OPEN)
      return;

   int frames_drained = 0;
   while(frames_drained < max_frames)
   {
      if((long)(GetMicrosecondCount() - drain_start_us) >= (long)budget_us)
         break;

      // 1. Finish any in-flight partial frame first (never pop until 100% sent!)
      if(g_inflight_active || g_tx_offset < g_tx_len)
      {
         if(!WsFlushPartialTx())
            break;
         frames_drained++;
         continue;
      }

      if(g_ws_state != WS_STATE_OPEN)
         break;

      // 2. Peek priority control lane (hello / catalog / Pong / heartbeat / dedup gap)
      if(g_ctrl_size > 0)
      {
         uchar op = 0;
         uchar payload[];
         bool  is_gap = false;
         int   gap_sym = -1;
         if(CtrlPeek(op, payload, is_gap, gap_sym))
         {
            g_tx_len           = WsBuildClientFrame(op, payload, g_tx_buf);
            g_tx_offset        = 0;
            g_inflight_active  = true;
            g_inflight_is_ctrl = true;
            g_inflight_is_gap  = is_gap;
            g_inflight_sym_idx = gap_sym;
            if(!WsFlushPartialTx())
               break;
            frames_drained++;
            continue;
         }
      }

      // 2b. v2.19: LIVE-first scheduling with guaranteed recovery share. Retransmit originals when the
      //     live ring is idle, blocked by a full RTX buffer, or after 4 consecutive live frames.
      bool live_blocked = false;
      if(g_ring_size > 0 && g_rtx_count >= g_rtx_capacity && g_ring_sym_idx[g_ring_head] >= 0 && g_ring_last_seq[g_ring_head] > 0)
         live_blocked = true;
      if(g_rtx_replay_pending > 0 && (g_ring_size == 0 || live_blocked || g_rtx_replay_first || g_live_since_replay >= 4))
      {
         int rslot = RtxNextReplaySlot();
         if(rslot < 0)
         {
            g_rtx_replay_pending = 0;
            g_rtx_replay_first = false;
         }
         else
         {
            uchar rpayload[];
            Utf8Encode(RtxBuildReplayPayload(g_rtx_payload[rslot]), rpayload);
            g_tx_len                = WsBuildClientFrame(0x1, rpayload, g_tx_buf);
            g_tx_offset             = 0;
            g_inflight_active       = true;
            g_inflight_is_ctrl      = false;
            g_inflight_is_gap       = false;
            g_inflight_rtx_pos      = rslot;
            g_live_since_replay     = 0;
            if(!WsFlushPartialTx())
               break;
            frames_drained++;
            continue;
         }
      }
      if(live_blocked)
         break;

      // 3. Peek bounded data ring (ticks + DOM) — pop ONLY on full socket send!
      if(g_ring_size > 0)
      {
         g_live_since_replay++;
         string frame_json  = "";
         ulong  enq_ms      = 0;
         int    sym_idx     = -1;
         ulong  last_seq    = 0;
         long   end_ms      = 0;
         int    end_cnt     = 0;
         int    tick_cnt    = 0;
         bool   is_rec      = false;
         if(RingPeek(frame_json, enq_ms, sym_idx, last_seq, end_ms, end_cnt, tick_cnt, is_rec))
         {
            uchar payload[];
            Utf8Encode(frame_json, payload);
            g_tx_len                = WsBuildClientFrame(0x1, payload, g_tx_buf);
            g_tx_offset             = 0;
            g_inflight_active       = true;
            g_inflight_is_ctrl      = false;
            g_inflight_is_gap       = false;
            g_inflight_sym_idx      = sym_idx;
            g_inflight_last_seq     = last_seq;
            g_inflight_end_time_msc = end_ms;
            g_inflight_end_ms_count = end_cnt;
            g_inflight_tick_count   = tick_cnt;
            g_inflight_enqueued_ms  = enq_ms;
            g_inflight_is_recovery  = is_rec;
            if(!WsFlushPartialTx())
               break;
            frames_drained++;
            continue;
         }
      }

      break;
   }
}

//+------------------------------------------------------------------+
//| Catalog Initialization & Dynamic Discovery (358+ symbols, no cap) |
//+------------------------------------------------------------------+
void ParseStripSuffixes()
{
   g_strip_suffix_cnt = StringSplit(InpStripSuffixes, ',', g_strip_suffixes);
   if(g_strip_suffix_cnt <= 0)
   {
      ArrayResize(g_strip_suffixes, 2);
      g_strip_suffixes[0] = "m";
      g_strip_suffixes[1] = "c";
      g_strip_suffix_cnt  = 2;
   }
   else
   {
      for(int i = 0; i < g_strip_suffix_cnt; i++)
         g_strip_suffixes[i] = TrimCopy(g_strip_suffixes[i]);
   }
}

bool AddSymbolToCatalog(const string sym)
{
   if(StringLen(sym) == 0 || FindCursorByBrokerSymbol(sym) >= 0)
      return false;

   bool sel_ok = SymbolSelect(sym, true);
   if(!sel_ok)
   {
      ArrayResize(g_sub_failures, g_sub_failure_cnt + 1);
      g_sub_failures[g_sub_failure_cnt++] = sym;
   }

   int idx = g_symbol_count;
   ArrayResize(g_cursors, g_symbol_count + 1);
   g_symbol_count++;

   g_cursors[idx].broker_symbol       = sym;
   g_cursors[idx].broker_symbol_esc   = JsonEscape(sym);
   g_cursors[idx].canonical_symbol    = NormalizeCanonicalSymbol(sym);
   if(StringLen(g_cursors[idx].canonical_symbol) == 0)
   {
      g_cursors[idx].canonical_symbol = sym;
      StringToUpper(g_cursors[idx].canonical_symbol);
   }
   g_cursors[idx].instrument_id       = MakeInstrumentId(InpProviderId, g_effective_server, g_effective_acct, sym);
   g_cursors[idx].instrument_id_esc   = JsonEscape(g_cursors[idx].instrument_id);
   g_cursors[idx].asset_class         = InferAssetClassFromPath(SymbolInfoString(sym, SYMBOL_PATH));
   long cmode                         = SymbolInfoInteger(sym, SYMBOL_CHART_MODE);
   g_cursors[idx].chart_mode          = (cmode == SYMBOL_CHART_MODE_LAST) ? "LAST" : "BID";
   g_cursors[idx].digits              = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   g_cursors[idx].point               = SymbolInfoDouble(sym, SYMBOL_POINT);
   g_cursors[idx].tick_size           = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   g_cursors[idx].contract_size       = SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE);
   g_cursors[idx].selected            = sel_ok;

   g_cursors[idx].committed_time_msc  = 0;
   g_cursors[idx].live_scan_floor_msc = 0;
   g_cursors[idx].committed_ms_count  = 0;
   g_cursors[idx].committed_ms_hash   = 0;
   g_cursors[idx].committed_mid       = 0.0;
   g_cursors[idx].has_committed_mid   = false;
   g_cursors[idx].committed_seq       = 0;

   g_cursors[idx].transmitted_seq      = 0;
   g_cursors[idx].transmitted_time_msc = 0;

   g_cursors[idx].acked_seq           = 0;
   g_cursors[idx].acked_time_msc      = 0;
   g_cursors[idx].acked_ms_count      = 0;
   g_cursors[idx].acked_ms_hash       = 0;
   g_cursors[idx].ub_head             = 0;
   g_cursors[idx].ub_count            = 0;

   g_cursors[idx].dom_seq             = 0;
   g_cursors[idx].dom_subscribed      = false;

   ulong now_tk                       = GetTickCount64();
   g_cursors[idx].is_active           = false;
   g_cursors[idx].pinned_active       = false;
   g_cursors[idx].sym_class           = SYM_CLASS_COLD;
   g_cursors[idx].activity_ewma       = 0.0;
   g_cursors[idx].next_due_ms         = now_tk;
   g_cursors[idx].last_activity_ms    = 0;
   g_cursors[idx].last_polled_ms      = now_tk;
   g_cursors[idx].last_cycle_id       = 0;
   g_cursors[idx].fast_quote_time_msc = 0;

   ClearGapState(idx);
   g_cursors[idx].last_overlap_gap_msc = 0;
   g_cursors[idx].ticks_captured      = 0;
   g_cursors[idx].ambiguous_overlaps  = 0;

   MqlTick latest;
   if(SymbolInfoTick(sym, latest) && latest.time_msc > 0)
   {
      g_cursors[idx].committed_time_msc   = latest.time_msc;
      g_cursors[idx].committed_ms_count   = 1;
      g_cursors[idx].committed_ms_sigs[0] = BuildTickSig(latest, g_cursors[idx].digits);
      g_cursors[idx].committed_ms_hash    = HashCombine64(1469598103934665603ULL, BuildTickSigHash(latest));
      g_cursors[idx].acked_time_msc       = latest.time_msc;
      g_cursors[idx].acked_ms_count       = 1;
      g_cursors[idx].acked_ms_sigs[0]     = g_cursors[idx].committed_ms_sigs[0];
      g_cursors[idx].acked_ms_hash        = g_cursors[idx].committed_ms_hash;
      g_cursors[idx].fast_quote_time_msc  = latest.time_msc;
   }
   return true;
}

int InitCatalog()
{
   g_effective_server = TrimCopy(InpServerId);
   if(StringLen(g_effective_server) == 0)
      g_effective_server = TrimCopy(AccountInfoString(ACCOUNT_SERVER));
   if(StringLen(g_effective_server) == 0)
      g_effective_server = "default";

   g_effective_acct = TrimCopy(InpAccountType);
   if(StringLen(g_effective_acct) == 0)
      g_effective_acct = "standard";

   g_symbol_count    = 0;
   g_sub_failure_cnt = 0;
   ArrayResize(g_cursors, 0);
   ArrayResize(g_sub_failures, 0);

   int total = SymbolsTotal(false);
   for(int i = 0; i < total; i++)
   {
      string sym = SymbolName(i, false);
      AddSymbolToCatalog(sym);
   }

   g_catalog_revision = 1;
   return g_symbol_count;
}

void RescanCatalogForNewSymbols()
{
   int total = SymbolsTotal(false);
   string disc_json = "";
   int disc_cnt = 0;

   for(int i = 0; i < total; i++)
   {
      string sym = SymbolName(i, false);
      if(StringLen(sym) == 0 || FindCursorByBrokerSymbol(sym) >= 0)
         continue;
      if(AddSymbolToCatalog(sym))
      {
         if(disc_cnt++ > 0) disc_json += ",";
         disc_json += "\"" + JsonEscape(sym) + "\"";
      }
   }

   if(disc_cnt > 0)
   {
      g_catalog_revision++;
      EnqueueCatalogSnapshot(disc_json);
   }
}

//+------------------------------------------------------------------+
//| Crash-Safe Checkpointing (Persists ACKED Watermarks Only)         |
//+------------------------------------------------------------------+
void SaveCheckpoint(const bool force_save = false)
{
   if(!InpEnableCheckpoint || StringLen(TrimCopy(InpCheckpointFile)) == 0)
      return;
   if(!force_save && !g_checkpoint_dirty)
      return;
   int fh = FileOpen(InpCheckpointFile, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(fh == INVALID_HANDLE)
      return;
   FileWriteString(fh, "broker_symbol,instrument_id,acked_time_msc,acked_ms_count,acked_seq\n");
   for(int i = 0; i < g_symbol_count; i++)
   {
      // CRITICAL-01: NEVER persist unacknowledged committed_time_msc as confirmed checkpoint!
      string line = StringFormat(
         "%s,%s,%I64d,%d,%I64u\n",
         g_cursors[i].broker_symbol,
         g_cursors[i].instrument_id,
         g_cursors[i].acked_time_msc,
         g_cursors[i].acked_ms_count,
         g_cursors[i].acked_seq
      );
      FileWriteString(fh, line);
   }
   FileClose(fh);
   g_checkpoint_dirty = false;
}

void LoadCheckpoint()
{
   if(!InpEnableCheckpoint || StringLen(TrimCopy(InpCheckpointFile)) == 0)
      return;
   int fh = FileOpen(InpCheckpointFile, FILE_READ | FILE_TXT | FILE_ANSI);
   if(fh == INVALID_HANDLE)
      return;
   bool first = true;
   while(!FileIsEnding(fh))
   {
      string line = TrimCopy(FileReadString(fh));
      if(StringLen(line) == 0) continue;
      if(first) { first = false; continue; }
      string parts[];
      int ncols = StringSplit(line, ',', parts);
      if(ncols < 5) continue;
      int idx = FindCursorByInstrumentId(parts[1]);
      if(idx < 0) idx = FindCursorByBrokerSymbol(parts[0]);
      if(idx < 0) continue;

      long  ck_ms  = (long)StringToInteger(parts[2]);
      int   ck_cnt = (int)StringToInteger(parts[3]);
      ulong ck_ack = (ncols >= 6) ? (ulong)StringToInteger(parts[5]) : (ulong)StringToInteger(parts[4]);

      if(ck_ms > 0 && ck_ms > g_cursors[idx].acked_time_msc)
      {
         g_cursors[idx].acked_time_msc     = ck_ms;
         g_cursors[idx].acked_ms_count     = MathMax(0, MathMin(MAX_SAME_MS_SIGS, ck_cnt));
         g_cursors[idx].committed_time_msc = ck_ms;
         g_cursors[idx].committed_ms_count = g_cursors[idx].acked_ms_count;
      }
      if(ck_ack > g_cursors[idx].acked_seq)
      {
         g_cursors[idx].acked_seq       = ck_ack;
         g_cursors[idx].committed_seq   = MathMax(g_cursors[idx].committed_seq, ck_ack);
         g_cursors[idx].transmitted_seq = MathMax(g_cursors[idx].transmitted_seq, ck_ack);
      }
   }
   FileClose(fh);
}

//+------------------------------------------------------------------+
//| Balanced DOM Subscription Helpers (Idempotent Add / Release)      |
//+------------------------------------------------------------------+
bool SubscribeDomByIndex(const int idx)
{
   if(!InpEnableDom || idx < 0 || idx >= g_symbol_count)
      return false;
   if(g_cursors[idx].dom_subscribed)
      return true;
   if(MarketBookAdd(g_cursors[idx].broker_symbol))
   {
      g_cursors[idx].dom_subscribed = true;
      g_metrics.dom_add_count++;
      return true;
   }
   return false;
}

bool UnsubscribeDomByIndex(const int idx)
{
   if(idx < 0 || idx >= g_symbol_count)
      return false;
   if(!g_cursors[idx].dom_subscribed)
      return true;
   bool ok = MarketBookRelease(g_cursors[idx].broker_symbol);
   if(ok)
      g_metrics.dom_release_count++;
   g_cursors[idx].dom_subscribed = false;
   return ok;
}

void ReleaseAllDomSubscriptions()
{
   for(int i = 0; i < g_symbol_count; i++)
   {
      if(g_cursors[i].dom_subscribed)
      {
         if(MarketBookRelease(g_cursors[i].broker_symbol))
            g_metrics.dom_release_count++;
         g_cursors[i].dom_subscribed = false;
      }
   }
}

//+------------------------------------------------------------------+
//| Tick Identity Signature & Protocol V2 Tick Event Serialization    |
//+------------------------------------------------------------------+
ulong HashCombine64(const ulong h, const ulong v)
{
   ulong x = h ^ v;
   return x * 1099511628211ULL;
}

ulong BuildTickSigHash(const MqlTick &t)
{
   ulong h = 1469598103934665603ULL;
   h = HashCombine64(h, (ulong)t.time_msc);
   h = HashCombine64(h, (ulong)MathRound(t.bid * 100000000.0));
   h = HashCombine64(h, (ulong)MathRound(t.ask * 100000000.0));
   h = HashCombine64(h, (ulong)MathRound(t.last * 100000000.0));
   h = HashCombine64(h, t.volume);
   h = HashCombine64(h, (ulong)MathRound(t.volume_real * 100000000.0));
   h = HashCombine64(h, (ulong)t.flags);
   return h;
}

string BuildTickSig(const MqlTick &t, const int digits)
{
   int d = MathMax(0, MathMin(10, digits));
   return StringFormat(
      "%I64d|%s|%s|%s|%I64u|%.8f|%u",
      t.time_msc,
      DoubleToString(t.bid, d),
      DoubleToString(t.ask, d),
      DoubleToString(t.last, d),
      t.volume,
      t.volume_real,
      t.flags
   );
}

string FormatTickEventV2(const MqlTick &tk,
                         const ulong seq,
                         const ulong cap_utc_ms,
                         const int digits,
                         double &prev_mid,
                         bool &has_prev_mid)
{
   bool bid_valid   = MathIsValidNumber(tk.bid);
   bool ask_valid   = MathIsValidNumber(tk.ask);
   bool last_valid  = MathIsValidNumber(tk.last);
   bool vreal_valid = MathIsValidNumber(tk.volume_real);

   string qflags = "";
   int qcnt = 0;

   if(!bid_valid)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"nan_or_inf_rejected\"";
   }
   else if(tk.bid == 0.0)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"zero_bid\"";
   }
   else if(tk.bid < 0.0)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"invalid_price\"";
   }

   if(!ask_valid)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"nan_or_inf_rejected\"";
   }
   else if(tk.ask == 0.0)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"zero_ask\"";
   }
   else if(tk.ask < 0.0)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"invalid_price\"";
   }

   bool two_sided = (bid_valid && ask_valid && tk.bid > 0.0 && tk.ask > 0.0 && tk.bid <= tk.ask);
   if(bid_valid && ask_valid && tk.bid > 0.0 && tk.ask > 0.0 && tk.bid > tk.ask)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"crossed_quote\"";
   }
   else if((bid_valid && tk.bid > 0.0) != (ask_valid && tk.ask > 0.0))
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"one_sided_quote\"";
   }

   bool has_last = (last_valid && tk.last > 0.0);
   if(!has_last)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"last_unavailable\"";
   }

   string mid_s  = "null";
   string spr_s  = "null";
   string qdir_s = "null";
   if(two_sided)
   {
      double mid = (tk.bid + tk.ask) * 0.5;
      double spr = tk.ask - tk.bid;
      mid_s = DoubleToString(mid, MathMin(10, digits + 1));
      spr_s = DoubleToString(spr, MathMin(10, digits + 1));
      if(has_prev_mid)
      {
         if(mid > prev_mid)      qdir_s = "\"up\"";
         else if(mid < prev_mid) qdir_s = "\"down\"";
         else                    qdir_s = "\"unchanged\"";
      }
      prev_mid     = mid;
      has_prev_mid = true;
   }

   bool has_buy  = ((tk.flags & TICK_FLAG_BUY) != 0);
   bool has_sell = ((tk.flags & TICK_FLAG_SELL) != 0);
   string tside_s = "null";
   if(has_buy && !has_sell)       tside_s = "\"buy\"";
   else if(has_sell && !has_buy)  tside_s = "\"sell\"";

   bool has_trade = ((tk.flags & (TICK_FLAG_LAST | TICK_FLAG_BUY | TICK_FLAG_SELL)) != 0);
   bool has_quote = ((tk.flags & (TICK_FLAG_BID | TICK_FLAG_ASK)) != 0);
   bool has_vol   = ((tk.flags & TICK_FLAG_VOLUME) != 0);
   string kind_s  = "quote";
   if(has_trade && has_last)
      kind_s = "trade";
   else if(has_vol && !has_quote && !has_trade)
      kind_s = "volume_update";

   string src_ms_s = (tk.time_msc > 0) ? StringFormat("%I64d", tk.time_msc) : "null";
   string bid_s    = JsonDoubleOrNull(tk.bid, digits, true);
   string ask_s    = JsonDoubleOrNull(tk.ask, digits, true);
   string last_s   = has_last ? DoubleToString(tk.last, digits) : "null";
   string lastr_s  = JsonDoubleOrNull(tk.last, digits, true);
   string vreal_s  = (vreal_valid && tk.volume_real >= 0.0) ? DoubleToString(tk.volume_real, 6) : "null";

   return StringFormat(
      "{\"seq\":%I64u,\"source_time_ms_raw\":%s,\"source_time_utc_ms\":%s,"
      "\"capture_time_utc_ms\":%I64u,\"bid\":%s,\"ask\":%s,\"last\":%s,\"last_raw\":%s,"
      "\"volume_integer\":%I64u,\"volume_real\":%s,\"flags\":%u,"
      "\"mid\":%s,\"spread\":%s,\"price_valid\":%s,"
      "\"quote_direction\":%s,\"trade_side\":%s,"
      "\"quality_flags\":[%s],\"kind\":\"%s\"}",
      seq,
      src_ms_s,
      src_ms_s,
      cap_utc_ms,
      bid_s,
      ask_s,
      last_s,
      lastr_s,
      tk.volume,
      vreal_s,
      tk.flags,
      mid_s,
      spr_s,
      two_sided ? "true" : "false",
      qdir_s,
      tside_s,
      qflags,
      kind_s
   );
}

//+------------------------------------------------------------------+
//| v2.15: Re-anchor the same-ms overlap cursor on what the broker     |
//| buffer returns NOW (signatures + count + hash). Used when delivered|
//| ticks of the base ms are present by count but differ in content    |
//| (broker revision) or when the count shrank and the loss was        |
//| already reported. Prevents the same ms from re-opening a gap on    |
//| every poll (Gap Storm) while never advancing past missing data.    |
//+------------------------------------------------------------------+
void ResyncSameMsCursor(const int idx, const bool is_recovery, const int same_ms_cnt, const int digits,
                        int &base_ms_count, ulong &base_ms_hash)
{
   int  n = MathMin(base_ms_count, same_ms_cnt);
   ulong h = 1469598103934665603ULL;
   for(int k = 0; k < n; k++)
   {
      MqlTick tk = g_scratch_ticks[g_scratch_same_idx[k]];
      if(k < MAX_SAME_MS_SIGS)
      {
         if(is_recovery)
            g_cursors[idx].rec_cursor_ms_sigs[k] = BuildTickSig(tk, digits);
         else
            g_cursors[idx].committed_ms_sigs[k]  = BuildTickSig(tk, digits);
      }
      h = HashCombine64(h, BuildTickSigHash(tk));
   }
   base_ms_count = n;
   base_ms_hash  = h;
   if(is_recovery)
   {
      g_cursors[idx].rec_cursor_ms_count = n;
      g_cursors[idx].rec_cursor_ms_hash  = h;
   }
   else
   {
      g_cursors[idx].committed_ms_count  = n;
      g_cursors[idx].committed_ms_hash   = h;
   }
}

//+------------------------------------------------------------------+
//| Transactional Bounded CopyTicksRange (v2.11)                      |
//| - Reuses global g_scratch_ticks[] (zero hot-loop allocation)      |
//| - Separates rec_scan_floor_msc from actual rec_cursor_time_msc    |
//| - Never advances committed cursor on ambiguous_overlap/saturation |
//| - Supports >64 / >256 same-ms multiplicity via 64-bit FNV-1a hash |
//+------------------------------------------------------------------+
int PollSymbolTransactional(const int idx, const bool is_recovery, bool &out_reached_end)
{
   out_reached_end = false;
   if(idx < 0 || idx >= g_symbol_count)
      return 0;

   // Live polling must NEVER race with active gap recovery for the same symbol
   if(!is_recovery && g_cursors[idx].needs_gap_recovery)
      return 0;

   long   base_time_msc = is_recovery ? g_cursors[idx].rec_cursor_time_msc : g_cursors[idx].committed_time_msc;
   int    base_ms_count = is_recovery ? g_cursors[idx].rec_cursor_ms_count : g_cursors[idx].committed_ms_count;
   ulong  base_ms_hash  = is_recovery ? g_cursors[idx].rec_cursor_ms_hash  : g_cursors[idx].committed_ms_hash;
   int    digits        = g_cursors[idx].digits;
   ulong  now_utc_ms    = NowUtcMs();

   // Quiet / closed market O(1) fast-path: if market has been idle > 60s and latest tick did not move, skip CopyTicks
   if(!is_recovery && base_time_msc > 0 && (long)now_utc_ms - base_time_msc > COPYTICKS_MAX_SPAN_MS)
   {
      MqlTick latest_chk;
      if(SymbolInfoTick(g_cursors[idx].broker_symbol, latest_chk) && latest_chk.time_msc > 0 &&
         latest_chk.time_msc <= base_time_msc)
         return 0;
   }

   // Separated scan floor vs actual tick cursor (both live and recovery!)
   long scan_anchor = base_time_msc;
   if(is_recovery)
   {
      if(g_cursors[idx].rec_scan_floor_msc > scan_anchor)
         scan_anchor = g_cursors[idx].rec_scan_floor_msc;
   }
   else
   {
      if(g_cursors[idx].live_scan_floor_msc > scan_anchor)
         scan_anchor = g_cursors[idx].live_scan_floor_msc;
   }

   long from_msc = (scan_anchor > InpOverlapWindowMs) ? (scan_anchor - InpOverlapWindowMs) : 0;
   if(from_msc == 0 && now_utc_ms > 5000)
      from_msc = (long)(now_utc_ms - 5000);

   long max_span   = is_recovery ? RECOVERY_CHUNK_SPAN_MS : COPYTICKS_MAX_SPAN_MS;
   long target_end = (is_recovery && g_cursors[idx].rec_target_time_msc > 0)
                     ? g_cursors[idx].rec_target_time_msc
                     : ((long)now_utc_ms + 2000);
   long to_msc     = MathMin(from_msc + max_span, target_end);
   if(to_msc <= from_msc)
      to_msc = from_msc + 1000;

   ResetLastError();
   int copied = CopyTicksRange(g_cursors[idx].broker_symbol, g_scratch_ticks, COPY_TICKS_ALL, from_msc, to_msc);
   if(copied < 0)
   {
      g_metrics.copyticks_errors++;
      return 0;
   }
   if(copied == 0)
   {
      if(is_recovery && to_msc >= target_end)
         out_reached_end = true;
      else if(is_recovery)
         // v2.11: Advance ONLY rec_scan_floor_msc; keep rec_cursor_time_msc & signatures intact!
         g_cursors[idx].rec_scan_floor_msc = to_msc;
      else if(to_msc < (long)now_utc_ms - 2000)
         g_cursors[idx].live_scan_floor_msc = to_msc;
      return 0;
   }

   EnsureScratchCapacity(copied);

   int same_ms_cnt = 0;
   int newer_cnt   = 0;
   for(int i = 0; i < copied; i++)
   {
      long t_msc = g_scratch_ticks[i].time_msc;
      if(base_time_msc > 0 && t_msc < base_time_msc)
         continue;
      if(base_time_msc > 0 && t_msc == base_time_msc)
         g_scratch_same_idx[same_ms_cnt++] = i;
      else
         g_scratch_newer_idx[newer_cnt++] = i;
   }

   int accepted_cnt = 0;
   if(base_time_msc > 0 && base_ms_count > 0)
   {
      if(same_ms_cnt == 0 && newer_cnt > 0)
      {
         // v2.12/v2.16: Eliminate false-positive ambiguous_overlap & Gap Storm:
         // 1) If from_msc > base_time_msc, scan_floor legitimately advanced across a quiet interval.
         // 2) If base_time_msc is older than 60s (broker buffer eviction / quiet hours), advance cleanly.
         // 3) If base_time_msc IS within active window yet missing from MT5 CopyTicksRange, emit ONE
         //    coalesced real gap notice (without re-scheduling an identical recovery loop) and advance
         //    onto newer_cnt so the symbol never stalls or triggers a 20k+ gap storm.
         bool base_in_window = (from_msc <= base_time_msc);
         bool base_aged_out  = ((long)now_utc_ms - base_time_msc) > 60000;
         if(base_in_window && !base_aged_out && !is_recovery)
         {
            g_cursors[idx].ambiguous_overlaps++;
            g_metrics.unrecoverable_overlap_gaps++;
            // Report a missing base tick ONCE per base ms; never re-open the same gap on later polls.
            if(g_cursors[idx].last_overlap_gap_msc != base_time_msc)
            {
               g_cursors[idx].last_overlap_gap_msc = base_time_msc;
               OpenOrCoalesceGap(
                  idx, "unrecoverable_overlap_missing_base", false, 0, 0,
                  base_time_msc, g_scratch_ticks[g_scratch_newer_idx[0]].time_msc,
                  false
               );
            }
            else
               g_metrics.gaps_coalesced++;
            // cursor now sits on a ms the broker no longer returns: re-anchor to avoid re-detection
            base_ms_count = 0;
            base_ms_hash  = 0;
            g_cursors[idx].committed_ms_count = 0;
            g_cursors[idx].committed_ms_hash  = 0;
         }
         for(int k = 0; k < newer_cnt; k++)
            g_scratch_accept_idx[accepted_cnt++] = g_scratch_newer_idx[k];
      }
      else if(same_ms_cnt > 0)
      {
         bool prefix_ok = (same_ms_cnt >= base_ms_count);
         if(prefix_ok)
         {
            if(base_ms_count <= MAX_SAME_MS_SIGS)
            {
               for(int k = 0; k < base_ms_count; k++)
               {
                  string expected_sig = is_recovery
                                        ? g_cursors[idx].rec_cursor_ms_sigs[k]
                                        : g_cursors[idx].committed_ms_sigs[k];
                  if(StringLen(expected_sig) > 0 &&
                     BuildTickSig(g_scratch_ticks[g_scratch_same_idx[k]], digits) != expected_sig)
                  {
                     prefix_ok = false;
                     break;
                  }
               }
            }
            else
            {
               // v2.11: >256 same-ms multiplicity verified via exact rolling 64-bit FNV-1a hash
               ulong prefix_hash = 1469598103934665603ULL;
               for(int k = 0; k < base_ms_count; k++)
                  prefix_hash = HashCombine64(prefix_hash, BuildTickSigHash(g_scratch_ticks[g_scratch_same_idx[k]]));
               if(base_ms_hash != 0 && prefix_hash != base_ms_hash)
                  prefix_ok = false;
            }
         }
         if(prefix_ok)
         {
            for(int k = base_ms_count; k < same_ms_cnt; k++)
               g_scratch_accept_idx[accepted_cnt++] = g_scratch_same_idx[k];
         }
         else
         {
            // v2.16: NEVER assume same tick count with different content is a safe broker revision.
            // Preserve original signatures before any resync and classify honestly:
            //   1) Pure multiset reorder (all original signatures still present): not a loss, emit only new ticks.
            //   2) Count shrink (same_ms_cnt < base_ms_count): real loss -> missing_same_ms_ticks + bounded recovery.
            //   3) Signature content mismatch (same_ms_cnt >= base_ms_count, not a reorder): explicit
            //      same_ms_signature_mismatch gap notice (deduplicated per base_time_msc) with preserved
            //      original signatures, then re-anchor cursor so it never enters a Gap Storm.
            bool ticks_missing    = (same_ms_cnt < base_ms_count);
            bool already_reported = (g_cursors[idx].last_overlap_gap_msc == base_time_msc);

            // Check multiset match when signature arrays are available (base_ms_count <= MAX_SAME_MS_SIGS)
            bool multiset_reorder = false;
            bool curr_matched[];
            if(!ticks_missing && base_ms_count <= MAX_SAME_MS_SIGS && same_ms_cnt <= MAX_SAME_MS_SIGS)
            {
               ArrayResize(curr_matched, same_ms_cnt);
               ArrayInitialize(curr_matched, false);
               string curr_sigs[];
               ArrayResize(curr_sigs, same_ms_cnt);
               for(int j = 0; j < same_ms_cnt; j++)
                  curr_sigs[j] = BuildTickSig(g_scratch_ticks[g_scratch_same_idx[j]], digits);

               int matched_orig = 0;
               for(int k = 0; k < base_ms_count; k++)
               {
                  string orig_sig = is_recovery
                                    ? g_cursors[idx].rec_cursor_ms_sigs[k]
                                    : g_cursors[idx].committed_ms_sigs[k];
                  for(int j = 0; j < same_ms_cnt; j++)
                  {
                     if(!curr_matched[j] && curr_sigs[j] == orig_sig)
                     {
                        curr_matched[j] = true;
                        matched_orig++;
                        break;
                     }
                  }
               }
               if(matched_orig == base_ms_count)
                  multiset_reorder = true;
            }

            if(multiset_reorder)
            {
               g_metrics.same_ms_reordered++;
               // Re-anchor on current ordering and emit ONLY unmatched genuinely new ticks
               ResyncSameMsCursor(idx, is_recovery, same_ms_cnt, digits, base_ms_count, base_ms_hash);
               for(int j = 0; j < same_ms_cnt; j++)
               {
                  if(!curr_matched[j])
                     g_scratch_accept_idx[accepted_cnt++] = g_scratch_same_idx[j];
               }
            }
            else if(ticks_missing)
            {
               // v2.17: Distinguish MT5 CopyTicksRange cache compaction (where every currently returned
               // tick at base_time_msc was ALREADY captured & emitted by us -> curr_sigs ⊆ orig_sigs,
               // zero ticks lost!) from a genuine tick loss/revision where unseen signatures appear or
               // multiplicity exceeds MAX_SAME_MS_SIGS.
               bool all_curr_already_sent = false;
               bool curr_seen[];
               if(base_ms_count <= MAX_SAME_MS_SIGS && same_ms_cnt <= MAX_SAME_MS_SIGS)
               {
                  ArrayResize(curr_seen, same_ms_cnt);
                  ArrayInitialize(curr_seen, false);
                  bool orig_used[];
                  ArrayResize(orig_used, base_ms_count);
                  ArrayInitialize(orig_used, false);
                  int matched_curr = 0;
                  for(int j = 0; j < same_ms_cnt; j++)
                  {
                     string csig = BuildTickSig(g_scratch_ticks[g_scratch_same_idx[j]], digits);
                     for(int k = 0; k < base_ms_count; k++)
                     {
                        if(orig_used[k])
                           continue;
                        string osig = is_recovery
                                      ? g_cursors[idx].rec_cursor_ms_sigs[k]
                                      : g_cursors[idx].committed_ms_sigs[k];
                        if(csig == osig)
                        {
                           orig_used[k] = true;
                           curr_seen[j] = true;
                           matched_curr++;
                           break;
                        }
                     }
                  }
                  if(matched_curr == same_ms_cnt)
                     all_curr_already_sent = true;
               }

               if(all_curr_already_sent)
               {
                  // All remaining ticks in MT5's cache for base_time_msc were already emitted.
                  // Count honestly in same_ms_cache_compactions, re-anchor cursor, and continue live
                  // polling with zero false Native Gap and zero recovery stall.
                  g_metrics.same_ms_cache_compactions++;
                  ResyncSameMsCursor(idx, is_recovery, same_ms_cnt, digits, base_ms_count, base_ms_hash);
               }
               else
               {
                  // Genuine same-ms shrink / unseen revision: count ONCE (never double-count via
                  // redundant recovery on the exact same already-read CopyTicksRange window).
                  g_cursors[idx].ambiguous_overlaps++;
                  g_metrics.same_ms_count_shrinks++;
                  if(!is_recovery && !already_reported)
                  {
                     g_cursors[idx].last_overlap_gap_msc = base_time_msc;
                     OpenOrCoalesceGap(
                        idx, "missing_same_ms_ticks", false, 0, 0,
                        base_time_msc,
                        (newer_cnt > 0) ? g_scratch_ticks[g_scratch_newer_idx[0]].time_msc : base_time_msc,
                        false
                     );
                  }
                  else if(!is_recovery)
                  {
                     g_metrics.gaps_coalesced++;
                  }
                  ResyncSameMsCursor(idx, is_recovery, same_ms_cnt, digits, base_ms_count, base_ms_hash);
                  // Emit any unseen ticks present in this ms so nothing newly visible is dropped
                  if(ArraySize(curr_seen) == same_ms_cnt)
                  {
                     for(int j = 0; j < same_ms_cnt; j++)
                     {
                        if(!curr_seen[j])
                           g_scratch_accept_idx[accepted_cnt++] = g_scratch_same_idx[j];
                     }
                  }
               }
               if(accepted_cnt == 0 && newer_cnt == 0 && is_recovery && to_msc >= target_end)
               {
                  out_reached_end = true;
                  return 0;
               }
            }
            else
            {
               // Same or larger count, but signature content changed (NOT a reorder):
               // Preserve first original signature for diagnostics and report explicitly ONCE per base_time_msc.
               g_cursors[idx].ambiguous_overlaps++;
               g_metrics.same_ms_sig_mismatches++;
               string preserved_orig_sig = (base_ms_count > 0)
                                           ? (is_recovery ? g_cursors[idx].rec_cursor_ms_sigs[0] : g_cursors[idx].committed_ms_sigs[0])
                                           : "";
               string curr_first_sig = BuildTickSig(g_scratch_ticks[g_scratch_same_idx[0]], digits);
               if(!is_recovery && !already_reported)
               {
                  g_cursors[idx].last_overlap_gap_msc = base_time_msc;
                  PrintFormat(
                     "HuseynovlarFeedAdapter v2.19: same_ms_signature_mismatch sym=%s ms=%I64d base_cnt=%d curr_cnt=%d orig_sig=%s curr_sig=%s",
                     g_cursors[idx].broker_symbol, base_time_msc, base_ms_count, same_ms_cnt, preserved_orig_sig, curr_first_sig
                  );
                  OpenOrCoalesceGap(
                     idx, "same_ms_signature_mismatch", false, 0, 0,
                     base_time_msc,
                     (newer_cnt > 0) ? g_scratch_ticks[g_scratch_newer_idx[0]].time_msc : base_time_msc,
                     false
                  );
               }
               else if(!is_recovery)
               {
                  g_metrics.gaps_coalesced++;
               }
               ResyncSameMsCursor(idx, is_recovery, same_ms_cnt, digits, base_ms_count, base_ms_hash);
               int start_k = MathMin(base_ms_count, same_ms_cnt);
               for(int k = start_k; k < same_ms_cnt; k++)
                  g_scratch_accept_idx[accepted_cnt++] = g_scratch_same_idx[k];
               if(accepted_cnt == 0 && newer_cnt == 0 && is_recovery && to_msc >= target_end)
               {
                  out_reached_end = true;
                  return 0;
               }
            }
         }
      }
   }
   else
   {
      for(int k = 0; k < same_ms_cnt; k++)
         g_scratch_accept_idx[accepted_cnt++] = g_scratch_same_idx[k];
   }

   int max_pull = MathMax(1, MathMin(512, InpMaxTicksPerPull));
   int newer_taken = 0;
   for(int k = 0; k < newer_cnt && accepted_cnt < max_pull; k++)
   {
      g_scratch_accept_idx[accepted_cnt++] = g_scratch_newer_idx[k];
      newer_taken++;
   }

   bool more_in_window = (newer_taken < newer_cnt);
   if(accepted_cnt == 0)
   {
      if(is_recovery && to_msc >= target_end)
         out_reached_end = true;
      else if(is_recovery)
         g_cursors[idx].rec_scan_floor_msc = to_msc;
      else if(to_msc < (long)now_utc_ms - 2000)
         g_cursors[idx].live_scan_floor_msc = to_msc;
      return 0;
   }

   // --- STAGE 1: PREPARE (do NOT mutate committed cursor or local_seq yet!) ---
   ulong  cap_utc_ms      = NowUtcMs();
   ulong  staged_seq      = g_cursors[idx].committed_seq;
   ulong  first_seq       = staged_seq + 1;
   long   staged_time_msc = base_time_msc;
   int    staged_ms_count = base_ms_count;
   ulong  staged_ms_hash  = (base_ms_hash != 0) ? base_ms_hash : 1469598103934665603ULL;
   string staged_sigs[MAX_SAME_MS_SIGS];
   for(int k = 0; k < MathMin(base_ms_count, MAX_SAME_MS_SIGS); k++)
      staged_sigs[k] = is_recovery ? g_cursors[idx].rec_cursor_ms_sigs[k] : g_cursors[idx].committed_ms_sigs[k];
   double staged_mid     = g_cursors[idx].committed_mid;
   bool   staged_has_mid = g_cursors[idx].has_committed_mid;

   string events_json = "";
   for(int i = 0; i < accepted_cnt; i++)
   {
      MqlTick tk = g_scratch_ticks[g_scratch_accept_idx[i]];
      staged_seq++;
      string item = FormatTickEventV2(tk, staged_seq, cap_utc_ms, digits, staged_mid, staged_has_mid);
      if(i > 0) events_json += ",";
      events_json += item;

      ulong tk_hash = BuildTickSigHash(tk);
      if(tk.time_msc > staged_time_msc)
      {
         staged_time_msc = tk.time_msc;
         staged_ms_count = 1;
         staged_ms_hash  = HashCombine64(1469598103934665603ULL, tk_hash);
         staged_sigs[0]  = BuildTickSig(tk, digits);
      }
      else if(tk.time_msc == staged_time_msc)
      {
         if(staged_ms_count < MAX_SAME_MS_SIGS)
            staged_sigs[staged_ms_count] = BuildTickSig(tk, digits);
         staged_ms_hash = HashCombine64(staged_ms_hash, tk_hash);
         staged_ms_count++;
      }
   }

   g_metrics.ticks_attempted += (ulong)accepted_cnt;

   string batch = StringFormat(
      "{\"type\":\"tick_batch\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"instrument_id\":\"%s\",\"provider_id\":\"%s\","
      "\"broker_symbol\":\"%s\",\"first_seq\":%I64u,\"is_recovery\":%s,\"events\":[%s]}",
      g_feed_id_esc,
      g_stream_epoch_esc,
      g_cursors[idx].instrument_id_esc,
      g_provider_id_esc,
      g_cursors[idx].broker_symbol_esc,
      first_seq,
      is_recovery ? "true" : "false",
      events_json
   );

   // --- STAGE 2: ENQUEUE ---
   if(!RingPush(batch, idx, staged_seq, staged_time_msc, staged_ms_count, accepted_cnt, is_recovery))
   {
      // CRITICAL-01: Enqueue FAILED -> DO NOT advance committed cursor or committed_seq!
      g_metrics.ticks_enqueue_rejected += (ulong)accepted_cnt;
      return 0;
   }

   // --- STAGE 3: COMMIT (only reached after RingPush succeeded!) ---
   g_cursors[idx].committed_seq     = staged_seq;
   g_cursors[idx].committed_mid     = staged_mid;
   g_cursors[idx].has_committed_mid = staged_has_mid;
   g_cursors[idx].ticks_captured   += (ulong)accepted_cnt;
   g_cursors[idx].is_active         = true;
   g_cursors[idx].last_activity_ms  = cap_utc_ms;

   if(is_recovery)
   {
      g_cursors[idx].rec_cursor_time_msc = staged_time_msc;
      g_cursors[idx].rec_scan_floor_msc  = MathMax(g_cursors[idx].rec_scan_floor_msc, staged_time_msc);
      g_cursors[idx].rec_cursor_ms_count = staged_ms_count;
      g_cursors[idx].rec_cursor_ms_hash  = staged_ms_hash;
      for(int k = 0; k < MathMin(staged_ms_count, MAX_SAME_MS_SIGS); k++)
         g_cursors[idx].rec_cursor_ms_sigs[k] = staged_sigs[k];
      g_metrics.recovered_ticks += (ulong)accepted_cnt;
      if(!more_in_window && to_msc >= target_end)
         out_reached_end = true;
   }
   else
   {
      // A notified, non-recovery gap is closed once the live cursor moved beyond it, so a LATER
      // distinct gap is counted as new while a repeat of the same one never is.
      if(g_cursors[idx].gap_state == GAP_STATE_NOTIFIED && !g_cursors[idx].needs_gap_recovery &&
         staged_time_msc > g_cursors[idx].gap_coalesced_to_ms)
         ClearGapState(idx);
      g_cursors[idx].committed_time_msc = staged_time_msc;
      g_cursors[idx].committed_ms_count = staged_ms_count;
      g_cursors[idx].committed_ms_hash  = staged_ms_hash;
      for(int k = 0; k < MathMin(staged_ms_count, MAX_SAME_MS_SIGS); k++)
         g_cursors[idx].committed_ms_sigs[k] = staged_sigs[k];
   }

   g_metrics.ticks_enqueued    += (ulong)accepted_cnt;
   g_metrics.rate_window_ticks += (ulong)accepted_cnt;

   // Separate latency metrics for live capture vs historical recovery
   // (original MqlTick.time_msc emitted on the wire is NEVER modified)
   if(staged_time_msc > 0)
   {
      long tz_ms       = BrokerTzOffsetMs();
      long tick_utc_ms = staged_time_msc - tz_ms;
      long raw_lag_ms  = (long)cap_utc_ms - tick_utc_ms;
      g_metrics.broker_tz_offset_ms = tz_ms;
      if(is_recovery)
      {
         LatencyObserve(g_lat_recovery_ms, (double)raw_lag_ms);
      }
      else
      {
         // Report signed broker-vs-host clock skew transparently without masking or inflating latency
         g_metrics.broker_clock_skew_ms = (raw_lag_ms < 0 && raw_lag_ms > -5000) ? raw_lag_ms : 0;
         LatencyObserve(g_lat_live_capture_ms, (double)raw_lag_ms);
      }
   }

   return accepted_cnt;
}

//+------------------------------------------------------------------+
//| Multi-Chunk Gap Recovery (v2.11: Fair Snapshot Round Robin)       |
//+------------------------------------------------------------------+
void RunRecoveryBounded(const ulong cycle_deadline_us)
{
   if(g_ws_state != WS_STATE_OPEN || g_symbol_count <= 0)
      return;
   if(!RingHasRecoveryCapacity())
      return;

   ulong start_us = GetMicrosecondCount();
   ulong rec_deadline = start_us + (ulong)MathMax(500, InpRecoveryBudgetUs);
   if(cycle_deadline_us > 0 && rec_deadline > cycle_deadline_us)
      rec_deadline = cycle_deadline_us;

   int processed = 0;
   // v2.11: Snapshot start index BEFORE loop so Round Robin never skips symbols quadratically!
   int rr_start  = g_recovery_rr_index % g_symbol_count;
   int last_idx  = rr_start;

   for(int step = 0; step < g_symbol_count && processed < MAX_GAP_RECOVER_PER_TICK; step++)
   {
      if(GetMicrosecondCount() >= rec_deadline)
         break;
      if(!RingHasRecoveryCapacity())
         break;

      int idx = (rr_start + step) % g_symbol_count;
      last_idx = idx;
      if(!g_cursors[idx].needs_gap_recovery)
         continue;

      bool reached_end = false;
      PollSymbolTransactional(idx, true, reached_end);
      processed++;

      if(reached_end)
      {
         // Sync committed cursor cleanly after full range recovery succeeds
         if(g_cursors[idx].rec_cursor_time_msc >= g_cursors[idx].committed_time_msc)
         {
            g_cursors[idx].committed_time_msc = g_cursors[idx].rec_cursor_time_msc;
            g_cursors[idx].committed_ms_count = g_cursors[idx].rec_cursor_ms_count;
            g_cursors[idx].committed_ms_hash  = g_cursors[idx].rec_cursor_ms_hash;
            for(int k = 0; k < MathMin(g_cursors[idx].rec_cursor_ms_count, MAX_SAME_MS_SIGS); k++)
               g_cursors[idx].committed_ms_sigs[k] = g_cursors[idx].rec_cursor_ms_sigs[k];
         }
         ClearGapState(idx);
      }
   }
   g_recovery_rr_index = (last_idx + 1) % g_symbol_count;
}

//+------------------------------------------------------------------+
//| Adaptive Deadline-Driven HOT/WARM/COLD/IDLE EWMA Scheduler (v2.11)|
//+------------------------------------------------------------------+
void UpdateSymbolClassAndDue(const int idx, const int got_ticks, const ulong age_ms, const ulong now_tick_ms, const ulong now_utc_ms)
{
   double dt_sec = MathMax(0.015, (double)age_ms / 1000.0);
   double inst_rate = (double)got_ticks / dt_sec;
   // Exponentially weighted moving average of ticks/sec (alpha = 0.25)
   g_cursors[idx].activity_ewma = g_cursors[idx].activity_ewma * 0.75 + inst_rate * 0.25;

   ulong interval_ms = IDLE_POLL_INTERVAL_MS;
   if(g_cursors[idx].pinned_active)
   {
      g_cursors[idx].sym_class = SYM_CLASS_HOT;
      g_cursors[idx].is_active = true;
      interval_ms = PINNED_ACTIVE_POLL_INTERVAL_MS;
   }
   else if(got_ticks > 0 || g_cursors[idx].activity_ewma >= 1.5)
   {
      g_cursors[idx].sym_class = SYM_CLASS_HOT;
      g_cursors[idx].is_active = true;
      interval_ms = HOT_POLL_INTERVAL_MS;
   }
   else if(g_cursors[idx].activity_ewma >= 0.2)
   {
      g_cursors[idx].sym_class = SYM_CLASS_WARM;
      g_cursors[idx].is_active = true;
      interval_ms = WARM_POLL_INTERVAL_MS;
   }
   else if(g_cursors[idx].last_activity_ms > 0 && now_utc_ms <= g_cursors[idx].last_activity_ms + ACTIVE_DEMOTE_MS * 3)
   {
      g_cursors[idx].sym_class = SYM_CLASS_COLD;
      g_cursors[idx].is_active = false;
      interval_ms = COLD_POLL_INTERVAL_MS;
   }
   else
   {
      g_cursors[idx].sym_class = SYM_CLASS_IDLE;
      g_cursors[idx].is_active = false;
      interval_ms = IDLE_POLL_INTERVAL_MS;
   }

   g_cursors[idx].next_due_ms = now_tick_ms + interval_ms;
}

void MaybeEmitFastQuote(const int idx, const ulong now_utc_ms)
{
   // Strictly OFF by default (InpEnableFastQuoteLane = false); zero artificial ticks, zero double publication
   if(!InpEnableFastQuoteLane || g_ws_state != WS_STATE_OPEN)
      return;
   MqlTick q;
   if(!SymbolInfoTick(g_cursors[idx].broker_symbol, q) || q.time_msc <= g_cursors[idx].fast_quote_time_msc)
      return;
   if(q.time_msc <= g_cursors[idx].committed_time_msc)
      return;
   g_cursors[idx].fast_quote_time_msc = q.time_msc;
   string qmsg = StringFormat(
      "{\"type\":\"quote_fast\",\"schema_version\":2,\"feed_id\":\"%s\",\"stream_epoch\":\"%s\","
      "\"instrument_id\":\"%s\",\"broker_symbol\":\"%s\",\"source_time_ms_raw\":%I64d,"
      "\"capture_time_utc_ms\":%I64u,\"bid\":%s,\"ask\":%s}",
      g_feed_id_esc, g_stream_epoch_esc, g_cursors[idx].instrument_id_esc, g_cursors[idx].broker_symbol_esc,
      q.time_msc, now_utc_ms,
      JsonDoubleOrNull(q.bid, g_cursors[idx].digits),
      JsonDoubleOrNull(q.ask, g_cursors[idx].digits)
   );
   uchar qbytes[];
   Utf8Encode(qmsg, qbytes);
   CtrlEnqueue(0x1, qbytes, false, -1);
}

void PollSingleScheduledSymbol(const int idx, const ulong now_tick_ms, const ulong now_utc_ms)
{
   if(g_cursors[idx].last_cycle_id == g_cycle_id)
      return;
   g_cursors[idx].last_cycle_id = g_cycle_id;

   ulong age_ms = (now_tick_ms >= g_cursors[idx].last_polled_ms) ? (now_tick_ms - g_cursors[idx].last_polled_ms) : 0;
   LatencyObserve(g_lat_poll_lag_ms, (double)age_ms);
   if(age_ms > g_metrics.max_polling_age_ms)
      g_metrics.max_polling_age_ms = age_ms;
   if(age_ms > (ulong)(SYMBOL_MAX_POLL_AGE_MS * 2))
      g_metrics.starvation_count++;
   g_cursors[idx].last_polled_ms = now_tick_ms;

   bool dummy_end = false;
   int got = PollSymbolTransactional(idx, false, dummy_end);
   UpdateSymbolClassAndDue(idx, got, age_ms, now_tick_ms, now_utc_ms);
   if(got > 0 && g_cursors[idx].pinned_active && g_ws_state == WS_STATE_OPEN &&
      g_socket != INVALID_HANDLE && SocketIsWritable(g_socket))
   {
      DrainTransportBounded(ONTICK_FLUSH_BUDGET_US, ONTICK_FLUSH_MAX_FRAMES);
   }
}

void RunPinnedActiveFastLane(const ulong now_tick_ms, const ulong now_utc_ms, const ulong cycle_deadline_us)
{
   if(g_symbol_count <= 0 || g_ws_state != WS_STATE_OPEN)
      return;
   // Reserve headroom for pinned active charts even when background backpressure is active
   if(g_ring_size >= g_ring_capacity - 16)
      return;
   for(int i = 0; i < g_symbol_count; i++)
   {
      if(cycle_deadline_us > 0 && GetMicrosecondCount() >= cycle_deadline_us)
         break;
      if(!g_cursors[i].pinned_active || g_cursors[i].last_cycle_id == g_cycle_id || g_cursors[i].needs_gap_recovery)
         continue;
      if(now_tick_ms < g_cursors[i].next_due_ms)
         continue;
      PollSingleScheduledSymbol(i, now_tick_ms, now_utc_ms);
   }
}

void RunFairCaptureInterleaved(const ulong now_tick_ms, const ulong now_utc_ms, const ulong cycle_deadline_us)
{
   if(g_symbol_count <= 0)
      return;

   UpdateBackpressureState();
   if(g_backpressure_active)
   {
      g_metrics.backpressure_paused_cycles++;
      return;
   }

   ulong cap_start_us = GetMicrosecondCount();
   ulong cap_deadline = cap_start_us + (ulong)MathMax(1000, InpCaptureBudgetUs);
   if(cycle_deadline_us > 0 && cap_deadline > cycle_deadline_us)
      cap_deadline = cycle_deadline_us;

   int slice_polled = 0;

   // Phase A: Deadline anti-starvation rescue (snapshot RR -> fair guaranteed bound for all symbols)
   int deadline_done = 0;
   int dl_start = g_deadline_rr_index % g_symbol_count;
   int dl_last  = dl_start;
   for(int step = 0; step < g_symbol_count && deadline_done < MAX_DEADLINE_PER_TICK; step++)
   {
      if(g_backpressure_active || GetMicrosecondCount() >= cap_deadline)
         break;
      int idx = (dl_start + step) % g_symbol_count;
      dl_last = idx;
      if(g_cursors[idx].last_cycle_id == g_cycle_id || g_cursors[idx].needs_gap_recovery)
         continue;
      ulong age = (now_tick_ms >= g_cursors[idx].last_polled_ms) ? (now_tick_ms - g_cursors[idx].last_polled_ms) : 0;
      if(age >= SYMBOL_MAX_POLL_AGE_MS)
      {
         PollSingleScheduledSymbol(idx, now_tick_ms, now_utc_ms);
         deadline_done++;
         slice_polled++;
         if(slice_polled % CAPTURE_SLICE_SYMBOLS == 0)
            DrainTransportBounded(InpDrainBudgetUs / 3, InpDrainMaxFramesPerTick / 2);
      }
   }
   g_deadline_rr_index = (dl_last + 1) % g_symbol_count;

   // Phase B: HOT class due symbols (snapshot RR, no artificial MAX_ACTIVE_PER_TICK=24 bottleneck)
   int hot_done  = 0;
   int hot_start = g_active_rr_index % g_symbol_count;
   int hot_last  = hot_start;
   for(int step = 0; step < g_symbol_count && hot_done < MAX_HOT_PER_TICK; step++)
   {
      if(g_backpressure_active || GetMicrosecondCount() >= cap_deadline)
         break;
      int idx = (hot_start + step) % g_symbol_count;
      hot_last = idx;
      if(g_cursors[idx].sym_class != SYM_CLASS_HOT ||
         g_cursors[idx].last_cycle_id == g_cycle_id ||
         g_cursors[idx].needs_gap_recovery)
         continue;
      if(now_tick_ms < g_cursors[idx].next_due_ms)
         continue;
      PollSingleScheduledSymbol(idx, now_tick_ms, now_utc_ms);
      hot_done++;
      slice_polled++;
      if(slice_polled % CAPTURE_SLICE_SYMBOLS == 0)
         DrainTransportBounded(InpDrainBudgetUs / 3, InpDrainMaxFramesPerTick / 2);
   }
   g_active_rr_index = (hot_last + 1) % g_symbol_count;

   // Phase C: WARM class due symbols (snapshot RR)
   int warm_done  = 0;
   int warm_start = g_warm_rr_index % g_symbol_count;
   int warm_last  = warm_start;
   for(int step = 0; step < g_symbol_count && warm_done < MAX_WARM_PER_TICK; step++)
   {
      if(g_backpressure_active || GetMicrosecondCount() >= cap_deadline)
         break;
      int idx = (warm_start + step) % g_symbol_count;
      warm_last = idx;
      if(g_cursors[idx].sym_class != SYM_CLASS_WARM ||
         g_cursors[idx].last_cycle_id == g_cycle_id ||
         g_cursors[idx].needs_gap_recovery)
         continue;
      if(now_tick_ms < g_cursors[idx].next_due_ms)
         continue;
      PollSingleScheduledSymbol(idx, now_tick_ms, now_utc_ms);
      warm_done++;
      slice_polled++;
      if(slice_polled % CAPTURE_SLICE_SYMBOLS == 0)
         DrainTransportBounded(InpDrainBudgetUs / 3, InpDrainMaxFramesPerTick / 2);
   }
   g_warm_rr_index = (warm_last + 1) % g_symbol_count;

   // Phase D: Full-catalog COLD/IDLE fairness sweep (snapshot RR, visits every symbol without starvation)
   int cat_slice = MathMin(g_symbol_count, MAX_CATALOG_PER_TICK);
   int cat_start = g_catalog_rr_index % g_symbol_count;
   int cat_last  = cat_start;
   for(int step = 0; step < cat_slice; step++)
   {
      if(g_backpressure_active || GetMicrosecondCount() >= cap_deadline)
         break;
      int idx = (cat_start + step) % g_symbol_count;
      cat_last = idx;
      if(g_cursors[idx].last_cycle_id == g_cycle_id || g_cursors[idx].needs_gap_recovery)
         continue;
      if(now_tick_ms < g_cursors[idx].next_due_ms)
      {
         MaybeEmitFastQuote(idx, now_utc_ms);
         continue;
      }
      PollSingleScheduledSymbol(idx, now_tick_ms, now_utc_ms);
      slice_polled++;
      if(slice_polled % CAPTURE_SLICE_SYMBOLS == 0)
         DrainTransportBounded(InpDrainBudgetUs / 3, InpDrainMaxFramesPerTick / 2);
   }
   g_catalog_rr_index = (cat_last + 1) % g_symbol_count;
}

//+------------------------------------------------------------------+
//| OnBookEvent — Real Broker DOM Snapshot (Zero Fabricated Sizes)    |
//+------------------------------------------------------------------+
void OnBookEvent(const string &symbol)
{
   if(!InpEnableDom)
      return;

   MqlBookInfo book[];
   if(!MarketBookGet(symbol, book))
      return;

   int idx = FindCursorByBrokerSymbol(symbol);
   if(idx < 0)
      return;

   g_metrics.dom_events_total++;
   int total = ArraySize(book);
   string bids_json = "";
   string asks_json = "";
   int b_cnt = 0;
   int a_cnt = 0;
   bool any_size_missing = false;
   int digits = g_cursors[idx].digits;

   for(int i = 0; i < total; i++)
   {
      if(!MathIsValidNumber(book[i].price) || book[i].price <= 0.0)
         continue;

      string size_s = "null";
      if(MathIsValidNumber(book[i].volume_real) && book[i].volume_real > 0.0)
         size_s = DoubleToString(book[i].volume_real, 6);
      else if(book[i].volume > 0)
         size_s = IntegerToString((long)book[i].volume);
      else
         any_size_missing = true;

      string btype = "unknown";
      bool is_bid = false;
      bool is_ask = false;
      if(book[i].type == BOOK_TYPE_BUY)             { btype = "bid_limit";  is_bid = true; }
      else if(book[i].type == BOOK_TYPE_SELL)       { btype = "ask_limit";  is_ask = true; }
      else if(book[i].type == BOOK_TYPE_BUY_MARKET) { btype = "bid_market"; is_bid = true; }
      else if(book[i].type == BOOK_TYPE_SELL_MARKET){ btype = "ask_market"; is_ask = true; }

      string entry = StringFormat(
         "{\"price\":%s,\"size\":%s,\"book_type\":\"%s\"}",
         DoubleToString(book[i].price, digits),
         size_s,
         btype
      );

      if(is_bid && b_cnt < 20)
      {
         if(b_cnt++ > 0) bids_json += ",";
         bids_json += entry;
      }
      else if(is_ask && a_cnt < 20)
      {
         if(a_cnt++ > 0) asks_json += ",";
         asks_json += entry;
      }
   }

   if(b_cnt == 0 && a_cnt == 0)
      return;

   string depth_mode = (b_cnt > 1 || a_cnt > 1) ? "L2" : "L1";
   string qflags = "";
   int qcnt = 0;
   if(b_cnt == 0 || a_cnt == 0)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"one_sided_book\"";
   }
   if(any_size_missing)
   {
      if(qcnt++ > 0) qflags += ",";
      qflags += "\"size_unavailable\"";
   }

   ulong next_dom_seq = g_cursors[idx].dom_seq + 1;
   string snap = StringFormat(
      "{\"type\":\"dom_snapshot\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"instrument_id\":\"%s\",\"provider_id\":\"%s\","
      "\"broker_symbol\":\"%s\",\"seq\":%I64u,\"capture_time_utc_ms\":%I64u,"
      "\"source_time_ms_raw\":null,\"source_time_utc_ms\":null,"
      "\"depth_mode\":\"%s\",\"bids\":[%s],\"asks\":[%s],"
      "\"complete_snapshot\":true,\"quality_flags\":[%s]}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      JsonEscape(g_cursors[idx].instrument_id),
      JsonEscape(InpProviderId),
      JsonEscape(symbol),
      next_dom_seq,
      NowUtcMs(),
      depth_mode,
      bids_json,
      asks_json,
      qflags
   );
   if(RingPush(snap, -1, 0, 0, 0, 0, false))
      g_cursors[idx].dom_seq = next_dom_seq;
}

//+------------------------------------------------------------------+
//| Periodic Heartbeat (Sent via Control Lane with Full Telemetry)    |
//+------------------------------------------------------------------+
void MaybeEmitHeartbeat(const ulong now_tick_ms)
{
   if(g_ws_state != WS_STATE_OPEN)
      return;
   ulong hb_ms = (ulong)MathMax(1, InpHeartbeatIntervalSec) * 1000;
   if(now_tick_ms - g_last_hb_ms < hb_ms)
      return;

   ulong elapsed_ms = now_tick_ms - g_metrics.rate_window_start_ms;
   if(elapsed_ms >= 500)
   {
      double sec = (double)elapsed_ms / 1000.0;
      g_metrics.ticks_per_sec  = (double)g_metrics.rate_window_ticks / sec;
      g_metrics.frames_per_sec = (double)g_metrics.rate_window_frames / sec;
      g_metrics.rate_window_start_ms = now_tick_ms;
      g_metrics.rate_window_ticks    = 0;
      g_metrics.rate_window_frames   = 0;
   }

   double ring_util  = (g_ring_capacity > 0) ? ((double)g_ring_size / (double)g_ring_capacity) : 0.0;
   string last_ipc_s = (g_last_ipc_ok_utc_ms > 0) ? StringFormat("%I64u", g_last_ipc_ok_utc_ms) : "null";

   string hb = StringFormat(
      "{\"type\":\"heartbeat\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"capture_state\":\"%s\",\"ipc_state\":\"CONNECTED\","
      "\"catalog_count\":%d,\"last_successful_ipc_utc_ms\":%s,"
      "\"queue_depth\":%d,\"queue_oldest_age_ms\":%I64u,\"latest_acked_seq\":%I64u,"
      "\"metrics\":{"
      "\"source\":\"mql5_native\","
      "\"shadow_mode\":%s,"
      "\"ticks_per_sec\":%.2f,"
      "\"frames_per_sec\":%.2f,"
      "\"queue_depth\":%d,"
      "\"ring_capacity\":%d,"
      "\"ring_utilization\":%.4f,"
      "\"ctrl_queue_depth\":%d,"
      "\"backpressure_active\":%s,"
      "\"backpressure_episodes\":%I64u,"
      "\"frames_attempted\":%I64u,"
      "\"frames_enqueued\":%I64u,"
      "\"frames_transmitted\":%I64u,"
      "\"tick_batches_transmitted\":%I64u,"
      "\"dom_frames_transmitted\":%I64u,"
      "\"frames_acked\":%I64u,"
      "\"dropped_frames\":%I64u,"
      "\"ticks_attempted\":%I64u,"
      "\"ticks_enqueued\":%I64u,"
      "\"ticks_transmitted\":%I64u,"
      "\"ticks_enqueue_rejected\":%I64u,"
      "\"recovered_ticks\":%I64u,"
      "\"gaps_detected\":%I64u,"
      "\"gaps_coalesced\":%I64u,"
      "\"gaps_enqueued\":%I64u,"
      "\"gaps_sent\":%I64u,"
      "\"gaps_dropped\":%I64u,"
      "\"same_ms_reordered\":%I64u,"
      "\"same_ms_sig_mismatches\":%I64u,"
      "\"same_ms_count_shrinks\":%I64u,"
      "\"same_ms_cache_compactions\":%I64u,"
      "\"unrecoverable_overlap_gaps\":%I64u,"
      "\"broker_tz_offset_ms\":%I64d,"
      "\"broker_clock_skew_ms\":%I64d,"
      "\"max_polling_age_ms\":%I64u,"
      "\"starvation_count\":%I64u,"
      "\"inflight_requeued\":%I64u,"
      "\"copyticks_errors\":%I64u,"
      "\"ws_reconnects\":%I64u,"
      "\"acks_received\":%I64u,"
      "\"resumes_received\":%I64u,"
      "\"dom_events_total\":%I64u,"
      "\"live_capture_latency_ms\":%s,"
      "\"recovery_latency_ms\":%s,"
      "\"transport_latency_ms\":%s,"
      "\"polling_lag_ms\":%s,"
      "\"scan_duration_us\":%s,"
      "\"timer_jitter_us\":%s"
      "}}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      g_backpressure_active ? "BACKPRESSURE" : "RUNNING",
      g_symbol_count,
      last_ipc_s,
      g_ring_size,
      RingOldestAgeMs(),
      g_latest_acked_seq,
      InpShadowMode ? "true" : "false",
      g_metrics.ticks_per_sec,
      g_metrics.frames_per_sec,
      g_ring_size,
      g_ring_capacity,
      ring_util,
      g_ctrl_size,
      g_backpressure_active ? "true" : "false",
      g_metrics.backpressure_episodes,
      g_metrics.frames_attempted,
      g_metrics.frames_enqueued,
      g_metrics.frames_transmitted,
      g_metrics.tick_batches_transmitted,
      g_metrics.dom_frames_transmitted,
      g_metrics.frames_acked,
      g_metrics.frames_dropped_overflow,
      g_metrics.ticks_attempted,
      g_metrics.ticks_enqueued,
      g_metrics.ticks_transmitted,
      g_metrics.ticks_enqueue_rejected,
      g_metrics.recovered_ticks,
      g_metrics.gaps_detected,
      g_metrics.gaps_coalesced,
      g_metrics.gaps_enqueued,
      g_metrics.gaps_sent,
      g_metrics.gaps_dropped,
      g_metrics.same_ms_reordered,
      g_metrics.same_ms_sig_mismatches,
      g_metrics.same_ms_count_shrinks,
      g_metrics.same_ms_cache_compactions,
      g_metrics.unrecoverable_overlap_gaps,
      g_metrics.broker_tz_offset_ms,
      g_metrics.broker_clock_skew_ms,
      g_metrics.max_polling_age_ms,
      g_metrics.starvation_count,
      g_metrics.inflight_requeued_on_disconnect,
      g_metrics.copyticks_errors,
      g_metrics.ws_reconnects,
      g_metrics.acks_received,
      g_metrics.resumes_received,
      g_metrics.dom_events_total,
      LatencySummaryJson(g_lat_live_capture_ms),
      LatencySummaryJson(g_lat_recovery_ms),
      LatencySummaryJson(g_lat_transport_ms),
      LatencySummaryJson(g_lat_poll_lag_ms),
      LatencySummaryJson(g_lat_scan_us),
      LatencySummaryJson(g_lat_jitter_us)
   );

   // Send heartbeat via dedicated priority control lane (never blocked by tick backlog!)
   uchar hb_bytes[];
   Utf8Encode(hb, hb_bytes);
   CtrlEnqueue(0x1, hb_bytes, false, -1);
   g_last_hb_ms = now_tick_ms;
}

//+------------------------------------------------------------------+
//| OnInit                                                            |
//+------------------------------------------------------------------+
int OnInit()
{
   ZeroMemory(g_metrics);
   LatencyReset(g_lat_scan_us);
   LatencyReset(g_lat_jitter_us);
   LatencyReset(g_lat_transport_ms);
   LatencyReset(g_lat_live_capture_ms);
   LatencyReset(g_lat_recovery_ms);
   LatencyReset(g_lat_poll_lag_ms);

   g_ring_capacity = MathMax(256, InpRingCapacity);
   ArrayResize(g_ring_payload, g_ring_capacity);
   ArrayResize(g_ring_enqueued_ms, g_ring_capacity);
   ArrayResize(g_ring_sym_idx, g_ring_capacity);
   ArrayResize(g_ring_last_seq, g_ring_capacity);
   ArrayResize(g_ring_end_time_msc, g_ring_capacity);
   ArrayResize(g_ring_end_ms_count, g_ring_capacity);
   ArrayResize(g_ring_tick_count, g_ring_capacity);
   ArrayResize(g_ring_is_recovery, g_ring_capacity);
   g_ring_head           = 0;
   g_ring_tail           = 0;
   g_ring_size           = 0;
   g_rtx_capacity = MathMax(256, InpRetransmitCapacity);
   ArrayResize(g_rtx_payload, g_rtx_capacity);
   ArrayResize(g_rtx_sym_idx, g_rtx_capacity);
   ArrayResize(g_rtx_first_seq, g_rtx_capacity);
   ArrayResize(g_rtx_last_seq, g_rtx_capacity);
   ArrayResize(g_rtx_tick_count, g_rtx_capacity);
   ArrayResize(g_rtx_sent_ms, g_rtx_capacity);
   ArrayResize(g_rtx_replay, g_rtx_capacity);
   ArrayResize(g_rtx_acked, g_rtx_capacity);
   g_rtx_head = 0;
   g_rtx_count = 0;
   g_rtx_replay_pending = 0;
   g_rtx_replay_scan = 0;
   g_inflight_rtx_pos = -1;
   g_backpressure_active = false;
   g_pending_gap_frames  = 0;

   g_ctrl_head           = 0;
   g_ctrl_tail           = 0;
   g_ctrl_size           = 0;
   g_inflight_active     = false;

   EnsureScratchCapacity(1024);

   MathSrand((uint)(GetMicrosecondCount() ^ (ulong)TimeLocal()));
   ParseStripSuffixes();
   g_auth_token        = LoadAuthToken();
   g_stream_epoch      = BuildStreamEpoch();
   g_feed_id_esc       = JsonEscape(InpFeedId);
   g_provider_id_esc   = JsonEscape(InpProviderId);
   g_stream_epoch_esc  = JsonEscape(g_stream_epoch);
   g_reconnect_backoff = MathMax(100, InpReconnectBaseMs);
   g_reconnect_due_ms  = 0;

   ulong now_tick = GetTickCount64();
   g_metrics.rate_window_start_ms = now_tick;
   g_last_hb_ms     = now_tick;
   g_last_rescan_ms = now_tick;
   g_last_ckpt_ms   = now_tick;

   InitCatalog();
   LoadCheckpoint();

   PrintFormat(
      "HuseynovlarFeedAdapter v2.19 OnInit: host=%s port=%d path=%s tls=%s token_loaded=%s symbols=%d chart=%s scan_ms=%d pinned_ms=%d ontick_flush_us=%d",
      InpBridgeHost,
      InpBridgePort,
      InpBridgePath,
      InpUseTLS ? "true" : "false",
      (StringLen(g_auth_token) > 0) ? "true" : "false",
      g_symbol_count,
      _Symbol,
      MathMax(1, InpScanIntervalMs),
      PINNED_ACTIVE_POLL_INTERVAL_MS,
      ONTICK_FLUSH_BUDGET_US
   );

   WsBeginConnect();
   EventSetMillisecondTimer(MathMax(1, InpScanIntervalMs));
   return INIT_SUCCEEDED;
}

//+------------------------------------------------------------------+
//| OnTick — Event-Driven Capture & Bounded Non-Blocking Flush (v2.19)|
//| Uses bounded CopyTicksRange + <=300us non-blocking flush (1-2     |
//| frames) ONLY when SocketIsWritable(g_socket) so live ticks never  |
//| wait for the next OnTimer() tick.                                 |
//+------------------------------------------------------------------+
void OnTick()
{
   if(g_ws_state != WS_STATE_OPEN)
      return;
   int idx = FindCursorByCanonicalOrRaw(_Symbol);
   if(idx < 0)
      return;
   bool reached_end = false;
   int got = PollSymbolTransactional(idx, false, reached_end);
   if(got > 0)
   {
      ulong now_tick_ms = GetTickCount64();
      g_cursors[idx].last_activity_ms = NowUtcMs();
      g_cursors[idx].last_polled_ms   = now_tick_ms;
      g_cursors[idx].next_due_ms      = now_tick_ms + (g_cursors[idx].pinned_active ? PINNED_ACTIVE_POLL_INTERVAL_MS : HOT_POLL_INTERVAL_MS);
      if(g_socket != INVALID_HANDLE && SocketIsWritable(g_socket))
         DrainTransportBounded(ONTICK_FLUSH_BUDGET_US, ONTICK_FLUSH_MAX_FRAMES);
   }
}

//+------------------------------------------------------------------+
//| OnTimer — Unified Adaptive Cycle Deadline (v2.19)                 |
//+------------------------------------------------------------------+
void OnTimer()
{
   ulong now_us = GetMicrosecondCount();
   if(g_metrics.last_scan_start_us > 0)
   {
      long actual_us = (long)(now_us - g_metrics.last_scan_start_us);
      long target_us = (long)MathMax(1, InpScanIntervalMs) * 1000;
      long jitter_us = actual_us - target_us;
      g_metrics.last_timer_jitter_us = jitter_us;
      LatencyObserve(g_lat_jitter_us, (double)jitter_us);
      long abs_j = (jitter_us >= 0) ? jitter_us : -jitter_us;
      if(abs_j > g_metrics.max_abs_jitter_us)
         g_metrics.max_abs_jitter_us = abs_j;
   }
   g_metrics.last_scan_start_us = now_us;
   g_metrics.scans_total++;
   g_cycle_id++;

   // v2.11: Unified adaptive cycle deadline clamped to <= 80% of timer interval (zero budget overrun)
   ulong max_safe_us       = (ulong)MathMax(2, InpScanIntervalMs) * 800;
   ulong eff_cycle_us      = (ulong)MathMax(2000, MathMin((int)max_safe_us, InpCycleBudgetUs));
   ulong cycle_deadline_us = now_us + eff_cycle_us;
   ulong post_reserve_us   = (ulong)MathMin((int)(eff_cycle_us / 4), InpDrainBudgetUs);
   ulong work_deadline_us  = (cycle_deadline_us > post_reserve_us) ? (cycle_deadline_us - post_reserve_us) : cycle_deadline_us;

   ulong now_tick_ms = GetTickCount64();
   ulong now_utc_ms  = NowUtcMs();

   // 1. Transport PRE-drain (read ACKs/resumes/pings + drain backlog BEFORE capture)
   int pre_budget_us = (int)MathMin((ulong)InpDrainBudgetUs, (eff_cycle_us / 3));
   DrainTransportBounded(pre_budget_us, InpDrainMaxFramesPerTick);

   // 2. Evaluate real backpressure hysteresis
   UpdateBackpressureState();

   // 3. Pinned Active Fast-Lane FIRST (fresh chart/DOM/tape ticks ALWAYS beat recovery & background!)
   if(GetMicrosecondCount() < work_deadline_us)
      RunPinnedActiveFastLane(now_tick_ms, now_utc_ms, work_deadline_us);

   // 4. Multi-chunk gap recovery (runs BEFORE background capture, AFTER pinned active live ticks)
   if(GetMicrosecondCount() < work_deadline_us)
      RunRecoveryBounded(work_deadline_us);

   // 5. Adaptive deadline-driven capture with interleaved mid-transport drain
   if(GetMicrosecondCount() < work_deadline_us)
      RunFairCaptureInterleaved(now_tick_ms, now_utc_ms, work_deadline_us);

   // 6. Maintenance (spread across cycles & deadline-gated so it never causes scan spikes)
   MaybeEmitHeartbeat(now_tick_ms);

   bool did_heavy_maint = false;
   if(GetMicrosecondCount() + 1500 < work_deadline_us &&
      now_tick_ms - g_last_rescan_ms >= (ulong)MathMax(5, InpCatalogRescanSec) * 1000)
   {
      RescanCatalogForNewSymbols();
      g_last_rescan_ms = now_tick_ms;
      did_heavy_maint = true;
   }

   if(!did_heavy_maint && InpEnableCheckpoint && g_checkpoint_dirty &&
      GetMicrosecondCount() + 1500 < work_deadline_us &&
      now_tick_ms - g_last_ckpt_ms >= (ulong)MathMax(2, InpCheckpointIntervalSec) * 1000)
   {
      SaveCheckpoint(false);
      g_last_ckpt_ms = now_tick_ms;
   }

   // 7. Transport POST-drain (immediately flush freshly captured frames within cycle deadline)
   ulong cur_us = GetMicrosecondCount();
   if(cur_us < cycle_deadline_us)
   {
      int post_budget = (int)MathMin((ulong)InpDrainBudgetUs, cycle_deadline_us - cur_us);
      DrainTransportBounded(MathMax(500, post_budget), InpDrainMaxFramesPerTick);
   }

   ulong dur_us = GetMicrosecondCount() - now_us;
   g_metrics.last_scan_duration_us = dur_us;
   LatencyObserve(g_lat_scan_us, (double)dur_us);
   if(dur_us > g_metrics.max_scan_duration_us)
      g_metrics.max_scan_duration_us = dur_us;
}

//+------------------------------------------------------------------+
//| OnDeinit — Clean Checkpoint, WS Close, Timer Kill, DOM Release    |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   PrintFormat(
      "HuseynovlarFeedAdapter v2.19 OnDeinit: reason=%d symbols=%d transmitted=%I64u dropped_overflow=%I64u copyticks_err=%I64u",
      reason,
      g_symbol_count,
      g_metrics.frames_transmitted,
      g_metrics.frames_dropped_overflow,
      g_metrics.copyticks_errors
   );
   EventKillTimer();
   SaveCheckpoint(true);

   if(g_socket != INVALID_HANDLE && g_ws_state == WS_STATE_OPEN && SocketIsConnected(g_socket))
   {
      uchar close_body[2] = {0x03, 0xE8};
      uchar close_frame[];
      int flen = WsBuildClientFrame(0x8, close_body, close_frame);
      if(SocketIsWritable(g_socket))
         SocketSend(g_socket, close_frame, flen);
   }
   WsDisconnect(false);
   ReleaseAllDomSubscriptions();
}
//+------------------------------------------------------------------+
