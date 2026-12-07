//+------------------------------------------------------------------+
//| HuseynovlarFeedAdapter.mq5                                       |
//| READ-ONLY · ZERO DLL IMPORTS · WINE-COMPATIBLE · PROTOCOL V2     |
//|                                                                  |
//| Native Multi-Symbol Market Data Capture Adapter for MT5          |
//| - Strictly READ-ONLY: zero order/position/account mutations.     |
//| - Pure non-blocking RFC 6455 WebSocket client over native MQL5   |
//|   sockets (SocketCreate/Connect/TlsHandshake/Send/Read/Close).   |
//| - Single adapter across all 358+ broker symbols with dynamic     |
//|   discovery, adaptive active/quiet round-robin fairness, and     |
//|   100% Python V2 parity for instrument_id & catalog collisions.  |
//| - Incremental CopyTicksRange with per-symbol cursors preserving  |
//|   same-millisecond multiplicity, overlap verification, gap       |
//|   detection/recovery, and periodic CSV checkpointing.            |
//| - Bounded ring buffer with non-blocking partial-send drain in    |
//|   OnTimer, ack/resume window tracking, backpressure & recovery.  |
//| - Balanced MarketBookAdd/MarketBookRelease with OnBookEvent DOM  |
//|   snapshots and zero fabricated sizes/prices/volumes.            |
//| - Honest latency telemetry: p50/p95/p99/p99.9/max.               |
//+------------------------------------------------------------------+
#property copyright "Huseynovlar Terminal"
#property version   "2.00"
#property strict

//--- Input parameters (read-only capture & local IPC knobs; NEVER hardcode secrets)
input string InpFeedId                = "main-exness";
input string InpProviderId            = "mt5_exness";
input string InpServerId              = "";           // Empty => AccountInfoString(ACCOUNT_SERVER) or "default"
input string InpAccountType           = "standard";   // Matches Python V2 MT5_ACCOUNT_TYPE (standard/raw/pro/cent)
input string InpStripSuffixes         = "m,c";        // Broker suffix stripping for canonical_symbol only
input string InpBridgeHost            = "127.0.0.1";  // Loopback-only local Python V2 IPC bridge
input int    InpBridgePort            = 18765;        // Local WebSocket IPC port
input string InpBridgePath            = "/native-ipc";
input bool   InpUseTLS                = false;        // false for loopback 127.0.0.1, true enables SocketTlsHandshake
input string InpAuthHeaderName        = "X-Native-Bridge-Token";
input string InpAuthToken             = "";           // Optional runtime input; prefer InpAuthTokenFile
input string InpAuthTokenFile         = "huseynovlar_native_ipc.token"; // MQL5/Files/<file>
input int    InpScanIntervalMs        = 15;           // Timer cadence (ms)
input int    InpMaxTicksPerPull       = 512;          // Bounded per-symbol CopyTicksRange chunk
input int    InpOverlapWindowMs       = 2;            // Overlap window (ms) for same-ms multiplicity check
input int    InpRingCapacity          = 16384;        // Bounded outbound JSON frame ring capacity
input int    InpDrainMaxFramesPerTick = 64;           // Max ring frames drained per OnTimer tick
input int    InpDrainBudgetUs         = 4000;         // Max drain budget (us) per OnTimer tick
input int    InpHeartbeatIntervalSec  = 5;            // Heartbeat emission cadence (sec)
input int    InpCatalogRescanSec      = 30;           // Dynamic new-symbol discovery cadence (sec)
input int    InpReconnectBaseMs       = 500;          // Initial exponential backoff (ms)
input int    InpReconnectMaxMs        = 15000;        // Max exponential backoff (ms)
input bool   InpEnableDom             = true;         // Enable OnBookEvent for subscribed DOM symbols
input bool   InpEnableCheckpoint      = true;         // Persist per-symbol cursors to MQL5/Files
input string InpCheckpointFile        = "huseynovlar_feed_checkpoint.csv";
input int    InpCheckpointIntervalSec = 10;           // Checkpoint save cadence (sec)
input bool   InpShadowMode            = false;        // Tag metadata for native_shadow runs

//--- Constants
#define MAX_SAME_MS_SIGS        64
#define MAX_WS_FRAME_BYTES      4194304
#define MAX_TX_CHUNK_BYTES      65536
#define CTRL_RING_CAPACITY      128
#define LATENCY_WINDOW_SIZE     1024
#define MAX_SYMBOLS_PER_TICK    64
#define MAX_ACTIVE_FAST_POLL    32
#define MAX_GAP_RECOVER_PER_TICK 4
#define WS_GUID                 "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

//--- WebSocket connection state machine
enum ENUM_WS_STATE
{
   WS_STATE_DISCONNECTED      = 0,
   WS_STATE_HANDSHAKE_SENDING = 1,
   WS_STATE_HANDSHAKE_READING = 2,
   WS_STATE_OPEN              = 3
};

//--- Per-symbol incremental cursor state
struct SymbolCursor
{
   string   broker_symbol;
   string   canonical_symbol;
   string   instrument_id;
   string   asset_class;
   string   chart_mode;
   int      digits;
   double   point;
   double   tick_size;
   double   contract_size;
   bool     selected;

   long     last_time_msc;
   int      last_ms_count;
   string   last_ms_sigs[MAX_SAME_MS_SIGS];
   double   last_mid;
   bool     has_last_mid;

   ulong    local_seq;
   ulong    acked_seq;
   long     last_acked_time_msc;
   ulong    dom_seq;

   bool     dom_subscribed;
   bool     is_active;
   ulong    last_activity_ms;

   bool     needs_gap_recovery;
   long     gap_from_time_msc;
   ulong    gap_from_seq;
   string   gap_reason;

   ulong    ticks_captured;
   ulong    ambiguous_overlaps;
};

//--- Bounded latency sample window (for honest p50/p95/p99/p99.9/max)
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

//--- Control frame queue item (Pong / Close / Ping)
struct CtrlFrame
{
   uchar    opcode;
   uchar    payload[];
};

//--- Telemetry counters
struct CaptureMetrics
{
   ulong    scans_total;
   ulong    last_scan_start_us;
   ulong    last_scan_duration_us;
   ulong    max_scan_duration_us;
   long     last_timer_jitter_us;
   long     max_abs_jitter_us;
   ulong    frames_enqueued;
   ulong    frames_sent;
   ulong    frames_dropped_overflow;
   ulong    ticks_total;
   ulong    recovered_ticks;
   ulong    gaps_emitted;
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
int            g_symbol_count      = 0;
int            g_rr_index          = 0;
int            g_catalog_revision  = 0;
string         g_stream_epoch      = "";
string         g_effective_server  = "default";
string         g_effective_acct    = "standard";
string         g_auth_token        = "";
string         g_strip_suffixes[];
int            g_strip_suffix_cnt  = 0;
string         g_sub_failures[];
int            g_sub_failure_cnt   = 0;

//--- Globals: metrics & latency histograms
CaptureMetrics g_metrics;
LatencyWindow  g_lat_scan_us;
LatencyWindow  g_lat_jitter_us;
LatencyWindow  g_lat_transport_ms;
ulong          g_latest_acked_seq  = 0;

//--- Globals: bounded outbound JSON ring buffer
string         g_ring_payload[];
ulong          g_ring_enqueued_ms[];
int            g_ring_sym_idx[];
ulong          g_ring_last_seq[];
int            g_ring_head         = 0;
int            g_ring_tail         = 0;
int            g_ring_size         = 0;
int            g_ring_capacity     = 16384;

//--- Globals: priority control frame queue (Pong / Close)
CtrlFrame      g_ctrl_queue[CTRL_RING_CAPACITY];
int            g_ctrl_head         = 0;
int            g_ctrl_tail         = 0;
int            g_ctrl_size         = 0;

//--- Globals: non-blocking RFC 6455 WebSocket client state
int            g_socket            = INVALID_HANDLE;
ENUM_WS_STATE  g_ws_state          = WS_STATE_DISCONNECTED;
string         g_ws_client_key     = "";
string         g_ws_expected_accept= "";
uchar          g_tx_buf[];
int            g_tx_len            = 0;
int            g_tx_offset         = 0;
uchar          g_rx_buf[];
int            g_rx_len            = 0;
uchar          g_rx_frag_buf[];
int            g_rx_frag_len       = 0;
uchar          g_rx_frag_opcode    = 0;
bool           g_rx_in_frag        = false;
ulong          g_reconnect_due_ms  = 0;
int            g_reconnect_backoff = 500;
ulong          g_handshake_start_ms= 0;
ulong          g_last_ipc_ok_utc_ms= 0;
ulong          g_last_hb_ms        = 0;
ulong          g_last_rescan_ms    = 0;
ulong          g_last_ckpt_ms      = 0;
bool           g_hello_queued      = false;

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
   // Combine UTC seconds with sub-second monotonic remainder for ms precision
   static ulong s_base_sec = 0;
   static ulong s_base_ms  = 0;
   ulong gmt_sec = (ulong)TimeGMT();
   ulong tick_ms = GetTickCount64();
   if(s_base_sec == 0 || gmt_sec != s_base_sec)
   {
      s_base_sec = gmt_sec;
      s_base_ms  = tick_ms;
      return gmt_sec * 1000;
   }
   ulong delta = tick_ms - s_base_ms;
   if(delta > 999)
      delta = 999;
   return gmt_sec * 1000 + delta;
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
//| Helper: Canonical alias lookup (parity with symbols.py)           |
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
   if(up == "BTCUSD"|| up == "BTCUSDT"|| up == "BTCUSDC" || up == "XBTUSD") return "BTCUSD";
   if(up == "ETHUSD"|| up == "ETHUSDT"|| up == "ETHUSDC") return "ETHUSD";
   if(up == "SOLUSD"|| up == "SOLUSDT"|| up == "SOLUSDC") return "SOLUSD";
   if(up == "BNBUSD"|| up == "BNBUSDT") return "BNBUSD";
   if(up == "XRPUSD"|| up == "XRPUSDT") return "XRPUSD";
   if(up == "ADAUSD"|| up == "ADAUSDT") return "ADAUSD";
   if(up == "DOGEUSD"|| up == "DOGEUSDT") return "DOGEUSD";
   if(up == "LTCUSD"|| up == "LTCUSDT") return "LTCUSD";
   if(up == "TONUSD"|| up == "TONUSDT") return "TONUSD";
   if(up == "AVAXUSD"|| up == "AVAXUSDT") return "AVAXUSD";
   if(up == "LINKUSD"|| up == "LINKUSDT") return "LINKUSD";
   if(up == "DOTUSD"|| up == "DOTUSDT") return "DOTUSD";
   if(up == "SUIUSD"|| up == "SUIUSDT") return "SUIUSD";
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

   // Strip explicit trailing lowercase single-char broker suffix (e.g. USTECm, XAUUSDc)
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

   // Strip trailing # signs
   while(StringLen(up) > 1 && StringGetCharacter(up, StringLen(up) - 1) == '#')
      up = StringSubstr(up, 0, StringLen(up) - 1);

   // Strip dot/underscore short suffix (.M, .PRO, _I)
   int dot_pos = StringFind(up, ".");
   if(dot_pos > 0 && (StringLen(up) - dot_pos - 1) >= 1 && (StringLen(up) - dot_pos - 1) <= 4)
      up = StringSubstr(up, 0, dot_pos);
   int und_pos = StringFind(up, "_");
   if(und_pos > 0 && (StringLen(up) - und_pos - 1) >= 1 && (StringLen(up) - und_pos - 1) <= 3)
      up = StringSubstr(up, 0, und_pos);

   mapped = CanonicalAliasLookup(up);
   if(StringLen(mapped) > 0) return mapped;

   // Strip multi-letter suffixes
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

   // Strip uppercase single-letter suffix ONLY for known bases (never chop PLATINUM/QUALCOMM)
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
//| JSON Formatting Helpers                                           |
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

//+------------------------------------------------------------------+
//| Minimal JSON Field Extraction for Control Messages (ack/resume)   |
//+------------------------------------------------------------------+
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

//+------------------------------------------------------------------+
//| Deterministic Stream Epoch & Symbol Lookup                        |
//+------------------------------------------------------------------+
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
//| Ring Buffer (RingPush / RingPop / Backpressure / Gap Marking)     |
//+------------------------------------------------------------------+
bool RingPush(const string &json_frame, const int sym_idx = -1, const ulong last_seq = 0)
{
   if(g_ring_size >= g_ring_capacity)
   {
      g_metrics.frames_dropped_overflow++;
      if(sym_idx >= 0 && sym_idx < g_symbol_count)
      {
         if(!g_cursors[sym_idx].needs_gap_recovery)
         {
            g_cursors[sym_idx].needs_gap_recovery = true;
            g_cursors[sym_idx].gap_from_time_msc  = (g_cursors[sym_idx].last_acked_time_msc > 0)
                                                    ? g_cursors[sym_idx].last_acked_time_msc
                                                    : g_cursors[sym_idx].last_time_msc;
            g_cursors[sym_idx].gap_from_seq       = g_cursors[sym_idx].acked_seq + 1;
            g_cursors[sym_idx].gap_reason         = "ring_overflow";
         }
      }
      return false;
   }
   g_ring_payload[g_ring_tail]     = json_frame;
   g_ring_enqueued_ms[g_ring_tail] = NowUtcMs();
   g_ring_sym_idx[g_ring_tail]     = sym_idx;
   g_ring_last_seq[g_ring_tail]    = last_seq;
   g_ring_tail = (g_ring_tail + 1) % g_ring_capacity;
   g_ring_size++;
   g_metrics.frames_enqueued++;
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

bool CtrlEnqueue(const uchar opcode, const uchar &payload[])
{
   if(g_ctrl_size >= CTRL_RING_CAPACITY)
      return false;
   g_ctrl_queue[g_ctrl_tail].opcode = opcode;
   int plen = ArraySize(payload);
   ArrayResize(g_ctrl_queue[g_ctrl_tail].payload, plen);
   if(plen > 0)
      ArrayCopy(g_ctrl_queue[g_ctrl_tail].payload, payload, 0, 0, plen);
   g_ctrl_tail = (g_ctrl_tail + 1) % CTRL_RING_CAPACITY;
   g_ctrl_size++;
   return true;
}

bool CtrlDequeue(uchar &out_opcode, uchar &out_payload[])
{
   if(g_ctrl_size <= 0)
      return false;
   out_opcode = g_ctrl_queue[g_ctrl_head].opcode;
   int plen = ArraySize(g_ctrl_queue[g_ctrl_head].payload);
   ArrayResize(out_payload, plen);
   if(plen > 0)
      ArrayCopy(out_payload, g_ctrl_queue[g_ctrl_head].payload, 0, 0, plen);
   ArrayResize(g_ctrl_queue[g_ctrl_head].payload, 0);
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

   // FIN=1, RSV=0, opcode
   out_frame[0] = (uchar)(0x80 | (opcode & 0x0F));

   // MASK=1 + payload length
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

   // Mandatory 4-byte client masking key (RFC 6455 Section 5.1)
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
//| Non-blocking Socket Lifecycle & Partial Send Cursor               |
//+------------------------------------------------------------------+
void WsDisconnect(const bool schedule_backoff = true)
{
   if(g_socket != INVALID_HANDLE)
   {
      SocketClose(g_socket);
      g_socket = INVALID_HANDLE;
   }
   g_ws_state      = WS_STATE_DISCONNECTED;
   g_tx_len        = 0;
   g_tx_offset     = 0;
   g_rx_len        = 0;
   g_rx_frag_len   = 0;
   g_rx_in_frag    = false;
   g_ctrl_head     = 0;
   g_ctrl_tail     = 0;
   g_ctrl_size     = 0;
   g_hello_queued  = false;

   if(schedule_backoff)
   {
      g_reconnect_due_ms = GetTickCount64() + (ulong)g_reconnect_backoff;
      g_reconnect_backoff = MathMin(InpReconnectMaxMs, g_reconnect_backoff * 2);
      g_metrics.ws_reconnects++;
   }
}

bool WsFlushPartialTx()
{
   if(g_socket == INVALID_HANDLE || g_tx_offset >= g_tx_len)
      return true;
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
         return true;
      }
      return false; // Partial send — will resume on next OnTimer tick without losing bytes
   }
   if(sent < 0)
   {
      int err = GetLastError();
      // Non-fatal EWOULDBLOCK / timeout stays open; fatal socket error disconnects cleanly
      if(err != 0 && err != 5273)
         WsDisconnect(true);
   }
   return false;
}

void WsBeginConnect()
{
   if(g_ws_state != WS_STATE_DISCONNECTED)
      return;
   if(GetTickCount64() < g_reconnect_due_ms)
      return;

   ResetLastError();
   g_socket = SocketCreate();
   if(g_socket == INVALID_HANDLE)
   {
      WsDisconnect(true);
      return;
   }

   // Short bounded connect timeout for loopback IPC
   if(!SocketConnect(g_socket, InpBridgeHost, (uint)InpBridgePort, 250))
   {
      WsDisconnect(true);
      return;
   }

   if(InpUseTLS)
   {
      if(!SocketTlsHandshake(g_socket, InpBridgeHost))
      {
         WsDisconnect(true);
         return;
      }
   }

   // Build RFC 6455 HTTP Upgrade request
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

   // Shift any trailing WebSocket frame bytes that arrived right after HTTP headers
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

   g_ws_state          = WS_STATE_OPEN;
   g_reconnect_backoff = InpReconnectBaseMs;
   g_last_ipc_ok_utc_ms= NowUtcMs();
   g_hello_queued      = false;
   return true;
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
            if(ack_seq > g_cursors[idx].acked_seq)
            {
               g_cursors[idx].acked_seq = ack_seq;
               g_cursors[idx].last_acked_time_msc = g_cursors[idx].last_time_msc;
            }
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
      // Parse cursors array entries: {"instrument_id":"...","after_seq":N}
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
                  g_cursors[idx].acked_seq = after_seq;
               if(after_seq > g_cursors[idx].local_seq)
                  g_cursors[idx].local_seq = after_seq;
               if(after_seq < g_cursors[idx].local_seq)
               {
                  // Receiver missed frames after after_seq -> mark for CopyTicksRange recovery
                  g_cursors[idx].needs_gap_recovery = true;
                  g_cursors[idx].gap_from_seq       = after_seq + 1;
                  g_cursors[idx].gap_from_time_msc  = (g_cursors[idx].last_acked_time_msc > 0)
                                                      ? g_cursors[idx].last_acked_time_msc
                                                      : g_cursors[idx].last_time_msc;
                  g_cursors[idx].gap_reason         = "resume_gap_recovery";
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

   // Bounded read per timer tick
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
      int got = SocketRead(g_socket, chunk, to_read, 1);
      if(got < 0)
      {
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

   // Decode all complete RFC 6455 frames currently buffered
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
         break; // Incomplete frame — wait for more bytes on next timer tick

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

      // Control frames (Ping, Pong, Close) can appear between fragmented data frames
      if(opcode == 0x9) // Ping -> immediate Pong with identical payload
      {
         g_metrics.ws_pings_received++;
         if(CtrlEnqueue(0xA, payload))
            g_metrics.ws_pongs_sent++;
         continue;
      }
      if(opcode == 0xA) // Pong
      {
         g_last_ipc_ok_utc_ms = NowUtcMs();
         continue;
      }
      if(opcode == 0x8) // Close -> echo Close and reconnect cleanly
      {
         uchar close_body[2] = {0x03, 0xE8}; // 1000 Normal Closure
         uchar close_frame[];
         int flen = WsBuildClientFrame(0x8, close_body, close_frame);
         if(SocketIsWritable(g_socket))
            SocketSend(g_socket, close_frame, flen);
         WsDisconnect(true);
         return;
      }

      // Data frames (Text 0x1, Binary 0x2, Continuation 0x0)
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

   // Compact unread tail in g_rx_buf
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
      "\"catalog_revision\":%d,\"implementation_version\":\"mql5-native-2.0.0\"}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      g_catalog_revision
   );
   uchar hello_bytes[];
   Utf8Encode(hello, hello_bytes);
   CtrlEnqueue(0x1, hello_bytes);

   EnqueueCatalogSnapshot(false, "");
   g_hello_queued = true;
}

void EnqueueCatalogSnapshot(const bool to_ring, const string discovered_json)
{
   string entries_json = "";
   for(int i = 0; i < g_symbol_count; i++)
   {
      SymbolCursor c = g_cursors[i];
      string entry = StringFormat(
         "{\"instrument_id\":\"%s\",\"provider_id\":\"%s\",\"broker_symbol\":\"%s\","
         "\"canonical_symbol\":\"%s\",\"server_id\":\"%s\",\"account_type\":\"%s\","
         "\"asset_class\":%s,\"digits\":%d,\"point\":%s,\"tick_size\":%s,"
         "\"contract_size\":%s,\"chart_mode\":%s,\"depth_available\":null,"
         "\"session_timezone\":null,\"subscription_delayed\":false,\"selected\":%s}",
         JsonEscape(c.instrument_id),
         JsonEscape(InpProviderId),
         JsonEscape(c.broker_symbol),
         JsonEscape(c.canonical_symbol),
         JsonEscape(g_effective_server),
         JsonEscape(g_effective_acct),
         JsonStringOrNull(c.asset_class),
         c.digits,
         JsonDoubleOrNull(c.point, 10, true),
         JsonDoubleOrNull(c.tick_size, 10, true),
         JsonDoubleOrNull(c.contract_size, 6, true),
         JsonStringOrNull(c.chart_mode),
         c.selected ? "true" : "false"
      );
      if(i > 0) entries_json += ",";
      entries_json += entry;
   }

   // Detect canonical alias collisions without dropping any raw symbol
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

   if(to_ring)
   {
      RingPush(snap, -1, 0);
   }
   else
   {
      uchar snap_bytes[];
      Utf8Encode(snap, snap_bytes);
      CtrlEnqueue(0x1, snap_bytes);
   }
}

//+------------------------------------------------------------------+
//| Bounded Ring & Control Drain in OnTimer (Non-blocking)            |
//+------------------------------------------------------------------+
void DrainTransportBounded()
{
   ulong drain_start_us = GetMicrosecondCount();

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
   while(frames_drained < InpDrainMaxFramesPerTick)
   {
      if((long)(GetMicrosecondCount() - drain_start_us) >= (long)InpDrainBudgetUs)
         break;

      // 1. Finish any in-flight partial frame first (never interleave!)
      if(g_tx_offset < g_tx_len)
      {
         if(!WsFlushPartialTx())
            break; // Socket backpressured; resume next timer tick
      }

      if(g_ws_state != WS_STATE_OPEN)
         break;

      // 2. Drain priority control frames (Pong / hello / catalog_snapshot)
      if(g_ctrl_size > 0)
      {
         uchar op = 0;
         uchar payload[];
         if(CtrlDequeue(op, payload))
         {
            g_tx_len    = WsBuildClientFrame(op, payload, g_tx_buf);
            g_tx_offset = 0;
            frames_drained++;
            if(!WsFlushPartialTx())
               break;
            continue;
         }
      }

      // 3. Drain bounded data frames from ring buffer
      if(g_ring_size > 0)
      {
         string frame_json = "";
         ulong enq_ms = 0;
         if(RingPop(frame_json, enq_ms))
         {
            ulong now_ms = NowUtcMs();
            if(now_ms >= enq_ms)
               LatencyObserve(g_lat_transport_ms, (double)(now_ms - enq_ms));

            uchar payload[];
            Utf8Encode(frame_json, payload);
            g_tx_len    = WsBuildClientFrame(0x1, payload, g_tx_buf);
            g_tx_offset = 0;
            frames_drained++;
            g_metrics.frames_sent++;
            g_metrics.rate_window_frames++;
            g_last_ipc_ok_utc_ms = now_ms;
            if(!WsFlushPartialTx())
               break;
            continue;
         }
      }

      break; // Nothing left to send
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

   SymbolCursor cur;
   cur.broker_symbol       = sym;
   cur.canonical_symbol    = NormalizeCanonicalSymbol(sym);
   if(StringLen(cur.canonical_symbol) == 0)
   {
      cur.canonical_symbol = sym;
      StringToUpper(cur.canonical_symbol);
   }
   cur.instrument_id       = MakeInstrumentId(InpProviderId, g_effective_server, g_effective_acct, sym);
   cur.asset_class         = InferAssetClassFromPath(SymbolInfoString(sym, SYMBOL_PATH));
   long cmode              = SymbolInfoInteger(sym, SYMBOL_CHART_MODE);
   cur.chart_mode          = (cmode == SYMBOL_CHART_MODE_LAST) ? "LAST" : "BID";
   cur.digits              = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   cur.point               = SymbolInfoDouble(sym, SYMBOL_POINT);
   cur.tick_size           = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   cur.contract_size       = SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE);
   cur.selected            = sel_ok;

   cur.last_time_msc       = 0;
   cur.last_ms_count       = 0;
   cur.last_mid            = 0.0;
   cur.has_last_mid        = false;
   cur.local_seq           = 0;
   cur.acked_seq           = 0;
   cur.last_acked_time_msc = 0;
   cur.dom_seq             = 0;
   cur.dom_subscribed      = false;
   cur.is_active           = false;
   cur.last_activity_ms    = 0;
   cur.needs_gap_recovery  = false;
   cur.gap_from_time_msc   = 0;
   cur.gap_from_seq        = 0;
   cur.gap_reason          = "";
   cur.ticks_captured      = 0;
   cur.ambiguous_overlaps  = 0;

   // Seed initial cursor from latest broker tick without fabricating timestamps
   MqlTick latest;
   if(SymbolInfoTick(sym, latest) && latest.time_msc > 0)
   {
      cur.last_time_msc = latest.time_msc;
      cur.last_ms_count = 1;
      cur.last_ms_sigs[0] = BuildTickSig(latest, cur.digits);
   }

   ArrayResize(g_cursors, g_symbol_count + 1);
   g_cursors[g_symbol_count++] = cur;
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
      EnqueueCatalogSnapshot(true, disc_json);
   }
}

//+------------------------------------------------------------------+
//| Checkpointing (Persist & Restore Per-Symbol Cursors)              |
//+------------------------------------------------------------------+
void SaveCheckpoint()
{
   if(!InpEnableCheckpoint || StringLen(TrimCopy(InpCheckpointFile)) == 0)
      return;
   int fh = FileOpen(InpCheckpointFile, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(fh == INVALID_HANDLE)
      return;
   FileWriteString(fh, "broker_symbol,instrument_id,last_time_msc,last_ms_count,local_seq,acked_seq\n");
   for(int i = 0; i < g_symbol_count; i++)
   {
      string line = StringFormat(
         "%s,%s,%I64d,%d,%I64u,%I64u\n",
         g_cursors[i].broker_symbol,
         g_cursors[i].instrument_id,
         g_cursors[i].last_time_msc,
         g_cursors[i].last_ms_count,
         g_cursors[i].local_seq,
         g_cursors[i].acked_seq
      );
      FileWriteString(fh, line);
   }
   FileClose(fh);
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
      if(StringSplit(line, ',', parts) < 6) continue;
      int idx = FindCursorByInstrumentId(parts[1]);
      if(idx < 0) idx = FindCursorByBrokerSymbol(parts[0]);
      if(idx < 0) continue;

      long ck_ms = (long)StringToInteger(parts[2]);
      int  ck_cnt = (int)StringToInteger(parts[3]);
      ulong ck_seq = (ulong)StringToInteger(parts[4]);
      ulong ck_ack = (ulong)StringToInteger(parts[5]);
      if(ck_ms > g_cursors[idx].last_time_msc)
      {
         g_cursors[idx].last_time_msc       = ck_ms;
         g_cursors[idx].last_ms_count       = MathMax(0, MathMin(MAX_SAME_MS_SIGS, ck_cnt));
         g_cursors[idx].last_acked_time_msc = ck_ms;
      }
      if(ck_seq > g_cursors[idx].local_seq)
         g_cursors[idx].local_seq = ck_seq;
      if(ck_ack > g_cursors[idx].acked_seq)
         g_cursors[idx].acked_seq = ck_ack;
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

void EmitGapFrame(const int idx,
                  const string reason,
                  const bool recoverable,
                  const ulong from_seq,
                  const ulong to_seq,
                  const long from_ms,
                  const long to_ms,
                  const string detail)
{
   SymbolCursor c = g_cursors[idx];
   string fseq_s = (from_seq > 0) ? StringFormat("%I64u", from_seq) : "null";
   string tseq_s = (to_seq > 0)   ? StringFormat("%I64u", to_seq)   : "null";
   string fms_s  = (from_ms > 0)  ? StringFormat("%I64d", from_ms)  : "null";
   string tms_s  = (to_ms > 0)    ? StringFormat("%I64d", to_ms)    : "null";

   string gap = StringFormat(
      "{\"type\":\"gap\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"instrument_id\":\"%s\","
      "\"from_seq\":%s,\"to_seq\":%s,"
      "\"from_source_time_ms\":%s,\"to_source_time_ms\":%s,"
      "\"reason\":\"%s\",\"recoverable\":%s,"
      "\"evidence\":{\"broker_symbol\":\"%s\",\"detail\":\"%s\"}}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      JsonEscape(c.instrument_id),
      fseq_s, tseq_s, fms_s, tms_s,
      JsonEscape(reason),
      recoverable ? "true" : "false",
      JsonEscape(c.broker_symbol),
      JsonEscape(detail)
   );
   RingPush(gap, -1, 0);
   g_metrics.gaps_emitted++;
}

string FormatTickEventV2(const MqlTick &tk,
                         const ulong seq,
                         const ulong cap_utc_ms,
                         const int digits,
                         double &prev_mid,
                         bool &has_prev_mid)
{
   bool bid_valid = MathIsValidNumber(tk.bid);
   bool ask_valid = MathIsValidNumber(tk.ask);
   bool last_valid = MathIsValidNumber(tk.last);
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

   string mid_s = "null";
   string spr_s = "null";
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

   // Confirmed trade aggressor side ONLY from broker flags (never inferred from mid)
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
//| Incremental CopyTicksRange Capture with Same-ms Multiplicity      |
//+------------------------------------------------------------------+
int PollSymbolIncremental(const int idx, const bool is_recovery = false)
{
   SymbolCursor cur = g_cursors[idx];
   long from_msc = 0;
   if(is_recovery && cur.gap_from_time_msc > 0)
      from_msc = (cur.gap_from_time_msc > InpOverlapWindowMs) ? (cur.gap_from_time_msc - InpOverlapWindowMs) : 0;
   else
      from_msc = (cur.last_time_msc > InpOverlapWindowMs) ? (cur.last_time_msc - InpOverlapWindowMs) : 0;

   long to_msc = (long)NowUtcMs() + 60000;

   MqlTick ticks[];
   ResetLastError();
   int copied = CopyTicksRange(cur.broker_symbol, ticks, COPY_TICKS_ALL, from_msc, to_msc);
   if(copied < 0)
   {
      g_metrics.copyticks_errors++;
      return 0;
   }
   if(copied == 0)
      return 0;

   // Partition into same-ms and strictly newer ticks while checking overlap prefix
   int same_ms_indices[];
   int same_ms_cnt = 0;
   int newer_indices[];
   int newer_cnt = 0;

   for(int i = 0; i < copied; i++)
   {
      long t_msc = ticks[i].time_msc;
      if(cur.last_time_msc > 0 && t_msc < cur.last_time_msc)
         continue;
      if(cur.last_time_msc > 0 && t_msc == cur.last_time_msc)
      {
         ArrayResize(same_ms_indices, same_ms_cnt + 1);
         same_ms_indices[same_ms_cnt++] = i;
      }
      else
      {
         ArrayResize(newer_indices, newer_cnt + 1);
         newer_indices[newer_cnt++] = i;
      }
   }

   // Verify ordered prefix at last_time_msc WITH multiplicity
   int accepted_indices[];
   int accepted_cnt = 0;

   if(cur.last_time_msc > 0 && cur.last_ms_count > 0)
   {
      if(same_ms_cnt >= MAX_SAME_MS_SIGS)
      {
         cur.ambiguous_overlaps++;
         EmitGapFrame(idx, "same_ms_saturation", false, 0, 0, cur.last_time_msc,
                      (newer_cnt > 0) ? ticks[newer_indices[0]].time_msc : cur.last_time_msc,
                      "same_ms_records_exceeded_buffer");
      }

      if(same_ms_cnt == 0 && newer_cnt > 0)
      {
         cur.ambiguous_overlaps++;
         EmitGapFrame(idx, "ambiguous_overlap", true, 0, 0, cur.last_time_msc,
                      ticks[newer_indices[0]].time_msc,
                      "overlap_boundary_missing_from_fetched_window");
      }
      else if(same_ms_cnt > 0)
      {
         int check_len = MathMin(cur.last_ms_count, MAX_SAME_MS_SIGS);
         bool prefix_ok = (same_ms_cnt >= check_len);
         if(prefix_ok)
         {
            for(int k = 0; k < check_len; k++)
            {
               if(BuildTickSig(ticks[same_ms_indices[k]], cur.digits) != cur.last_ms_sigs[k])
               {
                  prefix_ok = false;
                  break;
               }
            }
         }
         if(prefix_ok)
         {
            for(int k = check_len; k < same_ms_cnt; k++)
            {
               ArrayResize(accepted_indices, accepted_cnt + 1);
               accepted_indices[accepted_cnt++] = same_ms_indices[k];
            }
         }
         else
         {
            cur.ambiguous_overlaps++;
            EmitGapFrame(idx, "ambiguous_overlap", true, 0, 0, cur.last_time_msc,
                         (newer_cnt > 0) ? ticks[newer_indices[0]].time_msc : cur.last_time_msc,
                         "prefix_mismatch_at_overlap_millisecond");
         }
      }
   }
   else
   {
      for(int k = 0; k < same_ms_cnt; k++)
      {
         ArrayResize(accepted_indices, accepted_cnt + 1);
         accepted_indices[accepted_cnt++] = same_ms_indices[k];
      }
   }

   // Append strictly newer ticks up to InpMaxTicksPerPull
   int max_pull = MathMax(1, MathMin(512, InpMaxTicksPerPull));
   for(int k = 0; k < newer_cnt && accepted_cnt < max_pull; k++)
   {
      ArrayResize(accepted_indices, accepted_cnt + 1);
      accepted_indices[accepted_cnt++] = newer_indices[k];
   }

   if(accepted_cnt == 0)
   {
      g_cursors[idx] = cur;
      return 0;
   }

   ulong cap_utc_ms = NowUtcMs();
   ulong first_seq  = cur.local_seq + 1;
   string events_json = "";

   for(int i = 0; i < accepted_cnt; i++)
   {
      MqlTick tk = ticks[accepted_indices[i]];
      cur.local_seq++;
      cur.ticks_captured++;
      g_metrics.ticks_total++;
      g_metrics.rate_window_ticks++;
      if(is_recovery)
         g_metrics.recovered_ticks++;

      string item = FormatTickEventV2(tk, cur.local_seq, cap_utc_ms, cur.digits, cur.last_mid, cur.has_last_mid);
      if(i > 0) events_json += ",";
      events_json += item;

      // Advance cursor timestamp & same-ms ordered signatures
      if(tk.time_msc > cur.last_time_msc)
      {
         cur.last_time_msc   = tk.time_msc;
         cur.last_ms_count   = 1;
         cur.last_ms_sigs[0] = BuildTickSig(tk, cur.digits);
      }
      else if(tk.time_msc == cur.last_time_msc)
      {
         if(cur.last_ms_count < MAX_SAME_MS_SIGS)
            cur.last_ms_sigs[cur.last_ms_count] = BuildTickSig(tk, cur.digits);
         cur.last_ms_count++;
      }
   }

   cur.is_active        = true;
   cur.last_activity_ms = cap_utc_ms;
   g_cursors[idx]       = cur;

   string batch = StringFormat(
      "{\"type\":\"tick_batch\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"instrument_id\":\"%s\",\"provider_id\":\"%s\","
      "\"broker_symbol\":\"%s\",\"first_seq\":%I64u,\"events\":[%s]}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      JsonEscape(cur.instrument_id),
      JsonEscape(InpProviderId),
      JsonEscape(cur.broker_symbol),
      first_seq,
      events_json
   );
   RingPush(batch, idx, cur.local_seq);
   return accepted_cnt;
}

//+------------------------------------------------------------------+
//| Gap Recovery After Ring Overflow / Resume                         |
//+------------------------------------------------------------------+
void RecoverGapsBounded()
{
   if(g_ws_state != WS_STATE_OPEN)
      return;
   // Wait until ring buffer pressure eases below 75%
   if(g_ring_size * 4 >= g_ring_capacity * 3)
      return;

   int recovered_syms = 0;
   for(int i = 0; i < g_symbol_count && recovered_syms < MAX_GAP_RECOVER_PER_TICK; i++)
   {
      if(!g_cursors[i].needs_gap_recovery)
         continue;

      long g_from_ms = g_cursors[i].gap_from_time_msc;
      ulong g_from_seq = g_cursors[i].gap_from_seq;
      string g_reason = (StringLen(g_cursors[i].gap_reason) > 0) ? g_cursors[i].gap_reason : "ring_overflow";

      EmitGapFrame(i, g_reason, true, g_from_seq, g_cursors[i].local_seq,
                   g_from_ms, g_cursors[i].last_time_msc, "post_backpressure_recovery");
      PollSymbolIncremental(i, true);

      g_cursors[i].needs_gap_recovery = false;
      g_cursors[i].gap_from_time_msc  = 0;
      g_cursors[i].gap_from_seq       = 0;
      g_cursors[i].gap_reason         = "";
      recovered_syms++;
   }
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

      // Honest size: never fabricate 1.0 or substitute tick volume
      string size_s = "null";
      if(MathIsValidNumber(book[i].volume_real) && book[i].volume_real > 0.0)
         size_s = DoubleToString(book[i].volume_real, 6);
      else if(book[i].volume > 0)
         size_s = IntegerToString((long)book[i].volume);
      else
         any_size_missing = true;

      // Protocol V2 VALID_BOOK_TYPES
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

   g_cursors[idx].dom_seq++;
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
      g_cursors[idx].dom_seq,
      NowUtcMs(),
      depth_mode,
      bids_json,
      asks_json,
      qflags
   );
   RingPush(snap, -1, 0);
}

//+------------------------------------------------------------------+
//| Periodic Heartbeat with Full Telemetry & Percentiles              |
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

   double ring_util = (g_ring_capacity > 0) ? ((double)g_ring_size / (double)g_ring_capacity) : 0.0;
   string last_ipc_s = (g_last_ipc_ok_utc_ms > 0) ? StringFormat("%I64u", g_last_ipc_ok_utc_ms) : "null";

   string hb = StringFormat(
      "{\"type\":\"heartbeat\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"capture_state\":\"RUNNING\",\"ipc_state\":\"CONNECTED\","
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
      "\"dropped_frames\":%I64u,"
      "\"recovered_ticks\":%I64u,"
      "\"gaps_emitted\":%I64u,"
      "\"copyticks_errors\":%I64u,"
      "\"ws_reconnects\":%I64u,"
      "\"acks_received\":%I64u,"
      "\"resumes_received\":%I64u,"
      "\"dom_events_total\":%I64u,"
      "\"transport_latency_ms\":%s,"
      "\"scan_duration_us\":%s,"
      "\"timer_jitter_us\":%s"
      "}}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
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
      g_metrics.frames_dropped_overflow,
      g_metrics.recovered_ticks,
      g_metrics.gaps_emitted,
      g_metrics.copyticks_errors,
      g_metrics.ws_reconnects,
      g_metrics.acks_received,
      g_metrics.resumes_received,
      g_metrics.dom_events_total,
      LatencySummaryJson(g_lat_transport_ms),
      LatencySummaryJson(g_lat_scan_us),
      LatencySummaryJson(g_lat_jitter_us)
   );
   RingPush(hb, -1, 0);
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

   g_ring_capacity = MathMax(256, InpRingCapacity);
   ArrayResize(g_ring_payload, g_ring_capacity);
   ArrayResize(g_ring_enqueued_ms, g_ring_capacity);
   ArrayResize(g_ring_sym_idx, g_ring_capacity);
   ArrayResize(g_ring_last_seq, g_ring_capacity);
   g_ring_head = 0;
   g_ring_tail = 0;
   g_ring_size = 0;

   MathSrand((uint)(GetMicrosecondCount() ^ (ulong)TimeLocal()));
   ParseStripSuffixes();
   g_auth_token   = LoadAuthToken();
   g_stream_epoch = BuildStreamEpoch();
   g_reconnect_backoff = MathMax(100, InpReconnectBaseMs);
   g_reconnect_due_ms  = 0;

   ulong now_tick = GetTickCount64();
   g_metrics.rate_window_start_ms = now_tick;
   g_last_hb_ms     = now_tick;
   g_last_rescan_ms = now_tick;
   g_last_ckpt_ms   = now_tick;

   InitCatalog();
   LoadCheckpoint();

   // Initiate non-blocking local WebSocket IPC connection immediately
   WsBeginConnect();

   EventSetMillisecondTimer(MathMax(1, InpScanIntervalMs));
   return INIT_SUCCEEDED;
}

//+------------------------------------------------------------------+
//| OnTimer — Adaptive Capture + Bounded Non-Blocking WS Drain        |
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

   ulong now_tick_ms = GetTickCount64();
   ulong now_utc_ms  = NowUtcMs();

   // 1. Adaptive polling: priority active symbols + fair round-robin over full 358+ catalog
   if(g_symbol_count > 0)
   {
      int polled_active = 0;
      for(int i = 0; i < g_symbol_count && polled_active < MAX_ACTIVE_FAST_POLL; i++)
      {
         if(g_cursors[i].is_active)
         {
            int got = PollSymbolIncremental(i, false);
            polled_active++;
            // Demote quiet symbols after 10s of inactivity so active budget stays focused
            if(got == 0 && now_utc_ms > g_cursors[i].last_activity_ms + 10000)
               g_cursors[i].is_active = false;
         }
      }

      int rr_slice = MathMin(g_symbol_count, MAX_SYMBOLS_PER_TICK);
      for(int i = 0; i < rr_slice; i++)
      {
         int idx = (g_rr_index + i) % g_symbol_count;
         if(!g_cursors[idx].is_active)
            PollSymbolIncremental(idx, false);
      }
      g_rr_index = (g_rr_index + rr_slice) % g_symbol_count;
   }

   // 2. Bounded gap recovery after backpressure/resume
   RecoverGapsBounded();

   // 3. Periodic catalog rescan (dynamic new symbol discovery)
   if(now_tick_ms - g_last_rescan_ms >= (ulong)MathMax(5, InpCatalogRescanSec) * 1000)
   {
      RescanCatalogForNewSymbols();
      g_last_rescan_ms = now_tick_ms;
   }

   // 4. Periodic heartbeat with latency percentiles
   MaybeEmitHeartbeat(now_tick_ms);

   // 5. Periodic cursor checkpointing
   if(InpEnableCheckpoint && now_tick_ms - g_last_ckpt_ms >= (ulong)MathMax(2, InpCheckpointIntervalSec) * 1000)
   {
      SaveCheckpoint();
      g_last_ckpt_ms = now_tick_ms;
   }

   // 6. Non-blocking bounded WebSocket ring drain + partial send + inbound frame poll
   DrainTransportBounded();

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
   EventKillTimer();
   SaveCheckpoint();

   if(g_socket != INVALID_HANDLE && g_ws_state == WS_STATE_OPEN && SocketIsConnected(g_socket))
   {
      uchar close_body[2] = {0x03, 0xE8}; // 1000 Normal Closure
      uchar close_frame[];
      int flen = WsBuildClientFrame(0x8, close_body, close_frame);
      if(SocketIsWritable(g_socket))
         SocketSend(g_socket, close_frame, flen);
   }
   WsDisconnect(false);
   ReleaseAllDomSubscriptions();
}
//+------------------------------------------------------------------+
