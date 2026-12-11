// One-time, read-only evidence for the Native Account Gateway admission.
#property script_show_inputs

input datetime FirstDayUTC = 0;
input datetime LastDayUTC = 0;

string Quote(string text)
{
   StringReplace(text, "\\", "\\\\");
   StringReplace(text, "\"", "\\\"");
   StringReplace(text, "\r", "\\r");
   StringReplace(text, "\n", "\\n");
   StringReplace(text, "\t", "\\t");
   return "\"" + text + "\"";
}

string Amount(const double value, const int digits)
{
   return Quote(DoubleToString(value, digits));
}

string Ticket(const ulong value)
{
   return Quote((string)value);
}

string CurrencyPair(const string from, const string to)
{
   if(from == to || (to == "USC" && from == "USD"))
      return "";
   string target = to == "USC" ? "USD" : to;
   for(int i = 0; i < SymbolsTotal(true); ++i)
   {
      string sym = SymbolName(i, true);
      string base = SymbolInfoString(sym, SYMBOL_CURRENCY_BASE);
      string profit = SymbolInfoString(sym, SYMBOL_CURRENCY_PROFIT);
      if((base == from && profit == target) || (base == target && profit == from))
         return sym;
   }
   return "";
}

string SymbolRule(const string sym, const string currency)
{
   long mode = 0;
   double contract = 0, initial = 0, maintenance = 0, hedged = 0;
   string margin = SymbolInfoString(sym, SYMBOL_CURRENCY_MARGIN);
   if(StringLen(margin) != 3 || !SymbolInfoInteger(sym, SYMBOL_TRADE_CALC_MODE, mode)
      || !SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE, contract) || contract <= 0
      || !SymbolInfoDouble(sym, SYMBOL_MARGIN_INITIAL, initial)
      || !SymbolInfoDouble(sym, SYMBOL_MARGIN_MAINTENANCE, maintenance)
      || !SymbolInfoDouble(sym, SYMBOL_MARGIN_HEDGED, hedged))
      return "";
   string rates = "";
   string maintenance_rates = "";
   for(int kind = 0; kind < 8; ++kind)
   {
      double rate = 0, maintenance_rate = 0;
      if(!SymbolInfoMarginRate(sym, (ENUM_ORDER_TYPE)kind, rate, maintenance_rate))
         continue;
      if(StringLen(rates) > 0)
      {
         rates += ",";
         maintenance_rates += ",";
      }
      rates += Quote((string)kind) + ":" + Amount(rate, 12);
      maintenance_rates += Quote((string)kind) + ":" + Amount(maintenance_rate, 12);
   }
   return "{\"symbol\":" + Quote(sym) + ",\"calc_mode\":" + (string)mode
      + ",\"contract_size\":" + Amount(contract, 12) + ",\"initial_margin\":" + Amount(initial, 12)
      + ",\"maintenance_margin\":" + Amount(maintenance, 12) + ",\"hedged_margin\":" + Amount(hedged, 12)
      + ",\"margin_currency\":" + Quote(margin) + ",\"margin_rates\":{" + rates + "}"
      + ",\"maintenance_rates\":{" + maintenance_rates + "}"
      + ",\"conversion_symbol\":" + Quote(CurrencyPair(margin, currency)) + "}";
}

string OpenItem(const ulong ticket, const string sym, const int kind, const double volume,
                const double price, const double sl, const double tp)
{
   const int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   return "{\"ticket\":" + Ticket(ticket) + ",\"symbol\":" + Quote(sym)
      + ",\"kind\":" + (string)kind + ",\"digits\":" + (string)digits
      + ",\"volume\":" + Amount(volume, 8) + ",\"price\":" + Amount(price, digits)
      + ",\"sl\":" + Amount(sl, digits) + ",\"tp\":" + Amount(tp, digits) + "}";
}

void OnStart()
{
   datetime until = LastDayUTC + 86400;
   if(FirstDayUTC < D'2000.01.01' || FirstDayUTC % 86400 != 0 || LastDayUTC % 86400 != 0
      || until <= FirstDayUTC || until - FirstDayUTC > 31 * 86400 || until > TimeGMT())
   {
      Print("Choose between 1 and 31 completed UTC days.");
      return;
   }

   const long login = AccountInfoInteger(ACCOUNT_LOGIN);
   const string server = AccountInfoString(ACCOUNT_SERVER);
   const string currency = AccountInfoString(ACCOUNT_CURRENCY);
   const int digits = (int)AccountInfoInteger(ACCOUNT_CURRENCY_DIGITS);
   if(login <= 0 || server == "" || (currency != "USD" && currency != "USC")
      || digits < 0 || digits > 8 || !TerminalInfoInteger(TERMINAL_CONNECTED)
      || !HistorySelect(FirstDayUTC, until - 1) || HistoryDealsTotal() > 16000)
   {
      Print("The connected USD or USC account did not provide the selected history.");
      return;
   }

   string fees = "";
   for(int i = 0; i < HistoryDealsTotal(); ++i)
   {
      ulong ticket = HistoryDealGetTicket(i);
      double fee = 0;
      long magic = 0;
      if(ticket == 0 || !HistoryDealGetDouble(ticket, DEAL_FEE, fee)
         || !HistoryDealGetInteger(ticket, DEAL_MAGIC, magic))
      {
         Print("A history record could not be read.");
         return;
      }
      if(i > 0)
         fees += ",";
      fees += "{\"ticket\":" + Ticket(ticket) + ",\"fee\":" + Amount(fee, digits)
         + ",\"magic\":" + Ticket((ulong)magic) + "}";
   }

   string rules = "";
   int count = 0;
   for(int i = 0; i < SymbolsTotal(true) && count < 256; ++i)
   {
      string rule = SymbolRule(SymbolName(i, true), currency);
      if(rule == "")
         continue;
      if(count++ > 0)
         rules += ",";
      rules += rule;
   }

   const datetime stamp = TimeGMT();
   string positions = "", orders = "", position_magic = "", order_magic = "";
   string position_details = "", order_details = "";
   const int position_count = PositionsTotal(), order_count = OrdersTotal();
   for(int i = 0; i < position_count; ++i)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0)
         return;
      if(i > 0)
      {
         positions += ",";
         position_magic += ",";
         position_details += ",";
      }
      positions += Ticket(ticket);
      position_details += OpenItem(ticket, PositionGetString(POSITION_SYMBOL),
         (int)PositionGetInteger(POSITION_TYPE), PositionGetDouble(POSITION_VOLUME),
         PositionGetDouble(POSITION_PRICE_OPEN), PositionGetDouble(POSITION_SL), PositionGetDouble(POSITION_TP));
      position_magic += Ticket(ticket) + ":" + Ticket((ulong)PositionGetInteger(POSITION_MAGIC));
   }
   for(int i = 0; i < order_count; ++i)
   {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0)
         return;
      if(i > 0)
      {
         orders += ",";
         order_magic += ",";
         order_details += ",";
      }
      orders += Ticket(ticket);
      order_details += OpenItem(ticket, OrderGetString(ORDER_SYMBOL),
         (int)OrderGetInteger(ORDER_TYPE), OrderGetDouble(ORDER_VOLUME_CURRENT),
         OrderGetDouble(ORDER_PRICE_OPEN), OrderGetDouble(ORDER_SL), OrderGetDouble(ORDER_TP));
      order_magic += Ticket(ticket) + ":" + Ticket((ulong)OrderGetInteger(ORDER_MAGIC));
   }

   string totals = "\"balance\":" + Amount(AccountInfoDouble(ACCOUNT_BALANCE), digits)
      + ",\"credit\":" + Amount(AccountInfoDouble(ACCOUNT_CREDIT), digits)
      + ",\"profit\":" + Amount(AccountInfoDouble(ACCOUNT_PROFIT), digits)
      + ",\"equity\":" + Amount(AccountInfoDouble(ACCOUNT_EQUITY), digits)
      + ",\"margin\":" + Amount(AccountInfoDouble(ACCOUNT_MARGIN), digits)
      + ",\"margin_free\":" + Amount(AccountInfoDouble(ACCOUNT_MARGIN_FREE), digits)
      + ",\"margin_level\":" + Amount(AccountInfoDouble(ACCOUNT_MARGIN_LEVEL), 8);
   if(login != AccountInfoInteger(ACCOUNT_LOGIN) || server != AccountInfoString(ACCOUNT_SERVER)
      || position_count != PositionsTotal() || order_count != OrdersTotal())
   {
      Print("The account or open tickets changed. Export the current snapshot again.");
      return;
   }
   string filename = "TerminalAdmission-" + (string)stamp + ".json";
   int file = FileOpen(filename, FILE_WRITE | FILE_TXT | FILE_ANSI, 0, CP_UTF8);
   if(file == INVALID_HANDLE)
   {
      Print("MT5 could not open its local evidence file.");
      return;
   }
   FileWriteString(file, "{\"schema_version\":1,\"login\":" + Ticket((ulong)login)
      + ",\"server\":" + Quote(server) + ",\"currency\":" + Quote(currency)
      + ",\"currency_digits\":" + (string)digits + ",\"from_utc\":" + (string)((long)FirstDayUTC)
      + ",\"until_utc\":" + (string)((long)until) + ",\"captured_at_ms\":" + (string)((long)stamp * 1000)
      + ",\"totals\":{" + totals + "},\"position_tickets\":[" + positions + "],\"order_tickets\":[" + orders
      + "],\"positions\":[" + position_details + "],\"orders\":[" + order_details
      + "],\"position_magic\":{" + position_magic + "},\"order_magic\":{" + order_magic
      + "},\"fees\":[" + fees + "],\"symbols\":[" + rules + "]}");
   FileClose(file);
   Print("Evidence saved in MQL5\\Files\\", filename);
}
