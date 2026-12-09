// A dedicated chart runs a copy of the Bridge with all live/trading callbacks disabled.
// Terminal-local markers link that chart to the parent. No HTTP runs in the parent timer.
bool history_worker=false;
long history_child=0, history_parent=0;
ulong history_due=0, history_launch=0, history_renew=0;
bool history_restart_scan=false;
int history_errors=0, history_lock=INVALID_HANDLE;
string history_file="", history_lease="", history_pending="", history_state="";
long history_review=0;
string history_diagnostic="";
bool history_legacy=false,history_legacy_selected=false;
ulong history_legacy_due=0;
string HistoryTemplate(long chart) { return "ledger-worker-"+IntegerToString(chart)+".tpl"; }

string HistoryHash(string value)
  {
   uchar src[],key[],out[];
   int n=StringToCharArray(value,src,0,WHOLE_ARRAY,CP_UTF8);
   ArrayResize(src,n-1);
   if(CryptEncode(CRYPT_HASH_SHA256,src,key,out)!=32) return "";
   string hash="";
   for(int i=0;i<32;i++) hash+=StringFormat("%02x",out[i]);
   return hash;
  }

bool HistoryWorkerInit()
  {
   if(LedgerWorkerParent==0) return false;
   history_worker=true;
   history_parent=LedgerWorkerParent;
   FileDelete(HistoryTemplate(history_parent));
   string identity=HistoryHash(ApiBaseUrl+"|"+AccountInfoString(ACCOUNT_SERVER)+"|"+IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)));
   history_file="ledger-"+identity+".journal";
   history_lock=FileOpen(history_file+".lock",FILE_READ|FILE_WRITE|FILE_BIN);
   if(history_lock==INVALID_HANDLE){ ChartClose(ChartID()); return true; }
   if(FileIsExist(history_file))
     {
      int h=FileOpen(history_file,FILE_READ|FILE_TXT|FILE_UNICODE);
      if(h!=INVALID_HANDLE)
        {
         history_lease=FileReadString(h);
         history_review=StringToInteger(FileReadString(h));
         history_pending=FileReadString(h);
         FileClose(h);
        }
     }
   EventSetMillisecondTimer(500);
   return true;
  }

void HistoryEnsureWorker()
  {
   if(history_child!=0 && ChartSymbol(history_child)!="")
     {
      if(!FileIsExist(HistoryTemplate(ChartID())) || GetTickCount64()<history_launch) return;
      ChartClose(history_child); FileDelete(HistoryTemplate(ChartID())); history_child=0;
     }
   if(GetTickCount64()<history_launch) return;
   history_launch=GetTickCount64()+60000;
   string tpl=HistoryTemplate(ChartID());
   string path=MQLInfoString(MQL_PROGRAM_PATH);
   int pos=StringFind(path,"\\MQL5\\");
   if(pos<0 || StringFind(AccountApiKey,"\n")>=0 || StringFind(ApiBaseUrl,"\n")>=0
      || StringFind(AccountApiKey,"\r")>=0 || StringFind(ApiBaseUrl,"\r")>=0) return;
   path=StringSubstr(path,pos+6);
   string content="<chart>\r\n<expert>\r\nname="+MQLInfoString(MQL_PROGRAM_NAME)+"\r\npath="+path+
      "\r\nexpertmode=0\r\n<inputs>\r\nLedgerWorkerParent="+IntegerToString(ChartID())+
      "\r\nLedgerWorkerLegacyCursor="+IntegerToString((long)g_lastSyncedDealTicket)+
      "\r\nInitialHistoryDays="+IntegerToString(InitialHistoryDays)+
      "\r\nLedgerHistoryRepair=true\r\nLedgerWorkerFromSec="+IntegerToString((long)LedgerHistoryFrom)+
      "\r\nLedgerWorkerUntilSec="+IntegerToString((long)LedgerHistoryUntil)+
      "\r\nAccountApiKey="+AccountApiKey+"\r\nApiBaseUrl="+ApiBaseUrl+"\r\n</inputs>\r\n</expert>\r\n</chart>\r\n";
   int file=FileOpen(tpl,FILE_WRITE|FILE_TXT|FILE_UNICODE);
   if(file==INVALID_HANDLE) return;
   bool saved=FileWriteString(file,content)>0;
   FileClose(file);
   if(!saved){ FileDelete(tpl); return; }
   long child=ChartOpen(_Symbol,_Period);
   if(child==0){ FileDelete(tpl); return; }
   if(!ChartApplyTemplate(child,"\\Files\\"+tpl))
     { ChartClose(child); FileDelete(tpl); return; }
   history_child=child;
  }

void HistoryWorkerShutdown()
  {
   if(history_lock!=INVALID_HANDLE) FileClose(history_lock);
   if(!history_worker && history_child!=0) ChartClose(history_child);
   if(!history_worker && history_child!=0) FileDelete(HistoryTemplate(ChartID()));
  }

bool HistorySave()
  {
   string tmp=history_file+".tmp";
   int h=FileOpen(tmp,FILE_WRITE|FILE_TXT|FILE_UNICODE);
   if(h==INVALID_HANDLE) return false;
   string data=history_lease+"\r\n"+IntegerToString(history_review)+"\r\n"+history_pending+"\r\n"+history_state+"\r\n";
   bool ok=FileWriteString(h,data)>0;
   FileFlush(h); FileClose(h);
   return ok && FileMove(tmp,0,history_file,FILE_REWRITE);
  }

int HistoryRequest(string method,string path,string body,string &response)
  {
   char data[],result[];
   int n=StringToCharArray(body,data,0,WHOLE_ARRAY,CP_UTF8);
   ArrayResize(data,n-1);
   string headers="Content-Type: application/json\r\nX-Account-Api-Key: "+AccountApiKey+"\r\n", received;
   int status=WebRequest(method,BuildEndpointUrl("/history-sync/"+path),headers,2500,data,result,received);
   response=CharArrayToString(result,0,WHOLE_ARRAY,CP_UTF8);
   return status;
  }

bool HistoryEvent(ulong t,string &json)
  {
   long ts,kind,entry,order,position,magic;
   double profit,commission,swap,fee;
   string symbol;
   if(!HistoryDealGetInteger(t,DEAL_TIME_MSC,ts) || !HistoryDealGetInteger(t,DEAL_TYPE,kind)
      || !HistoryDealGetInteger(t,DEAL_ENTRY,entry) || !HistoryDealGetInteger(t,DEAL_ORDER,order)
      || !HistoryDealGetInteger(t,DEAL_POSITION_ID,position) || !HistoryDealGetInteger(t,DEAL_MAGIC,magic)
      || !HistoryDealGetString(t,DEAL_SYMBOL,symbol) || !HistoryDealGetDouble(t,DEAL_PROFIT,profit)
      || !HistoryDealGetDouble(t,DEAL_COMMISSION,commission) || !HistoryDealGetDouble(t,DEAL_SWAP,swap)
      || !HistoryDealGetDouble(t,DEAL_FEE,fee)) return false;
   json=StringFormat("{\"mt5_deal_ticket\":%I64u,\"time_msc\":%I64d,\"deal_type\":%d,\"entry_type\":%d,\"order_ticket\":%I64u,\"position_id\":%I64u,\"magic_number\":%I64d,\"symbol\":\"%s\",\"ledger_components\":{\"profit\":\"%.12f\",\"commission\":\"%.12f\",\"swap\":\"%.12f\",\"fee\":\"%.12f\"}}",t,ts,(int)kind,(int)entry,order,position,magic,EscapeJson(symbol),profit,commission,swap,fee);
   return true;
  }

bool HistoryPlausibleRange(const long start,const long end)
  {
   return start>=946684800000 && start<end && end<=((long)TimeTradeServer()+86400)*1000;
  }

bool HistoryPage()
  {
   long start=ExtractJsonLongField(history_state,"window_from_msc",-1), end=ExtractJsonLongField(history_state,"window_until_msc",-1);
   if(!HistoryPlausibleRange(start,end) || end-start>2678400000) return false;
   static int scan=0,total=0,used=0,eligible=0;
   static ulong tickets[64];
   static long times[64];
   if(history_restart_scan){ scan=0; history_restart_scan=false; }
   if(scan==0)
     {
      if(!HistorySelect((datetime)(start/1000),(datetime)((end-1)/1000))) return false;
      total=HistoryDealsTotal(); used=0; eligible=0;
     }
   string after=ExtractJsonStringField(history_state,"cursor_ticket");
   ulong cursor=0;
   for(int c=0;c<StringLen(after);c++) cursor=cursor*10+(ulong)(StringGetCharacter(after,c)-48);
   long stamp=ExtractJsonLongField(history_state,"cursor_msc");
   // Keep only the smallest 64 remaining tuples even if MT5 enumerates ties out of order.
   int stop=(int)MathMin(total,scan+2048);
   for(int i=scan;i<stop;i++)
     {
      ulong t=HistoryDealGetTicket(i); long ms;
      if(t==0 || !HistoryDealGetInteger(t,DEAL_TIME_MSC,ms)){ scan=0; return false; }
      if(ms<start || ms>=end || (after!="" && (ms<stamp || (ms==stamp && t<=cursor)))) continue;
      eligible++;
      int at=used;
      while(at>0 && (times[at-1]>ms || (times[at-1]==ms && tickets[at-1]>t)))
        { if(at<64){ times[at]=times[at-1]; tickets[at]=tickets[at-1]; } at--; }
      if(at<64){ times[at]=ms; tickets[at]=t; if(used<64)used++; }
     }
   scan=stop;
   if(scan<total) return true;
   scan=0;
   string rows="";
   int emitted=0;
   for(int i=0;i<used;i++)
     {
      string event;
      if(!HistoryEvent(tickets[i],event)) return false;
      if(StringLen(rows)+StringLen(event)>32000) break;
      rows+=(emitted==0?"":",")+event; emitted++;
     }
   if(used>0 && emitted==0) return false;
   string payload=StringFormat("\"start\":%I64d,\"end\":%I64d,\"after_msc\":%s,\"after_ticket\":%s,\"complete\":%s,\"events\":[%s]",start,end,after==""?"null":IntegerToString(stamp),after==""?"null":"\""+after+"\"",eligible==emitted?"true":"false",rows);
   string id=HistoryHash(history_lease+payload);
   if(id=="") return false;
   history_pending="{\"batch_id\":\""+id+"\",\"lease\":\""+history_lease+"\","+payload+"}";
   return HistorySave();
  }

bool HistoryLegacyCatchup()
  {
   static bool finished=false;
   static int index=0,total=0;
   static datetime from=0,until=0;
   if(finished) return false;
   if(!history_legacy_selected)
     {
      if(until==0){ until=TimeCurrent()+3600; from=TimeCurrent()-InitialHistoryDays*86400; }
      if(!HistorySelect(from,until)) return true;
      history_legacy_selected=true; total=HistoryDealsTotal();
     }
   int stop=(int)MathMin(index+256,total);
   while(index<stop)
     {
      ulong ticket=HistoryDealGetTicket(index);
      if(ticket==0){ history_legacy_selected=false; return true; }
      if(ticket<=LedgerWorkerLegacyCursor){ index++; continue; }
      // SendDealByTicket normally selects a single deal, which resets the enumeration.
      if(!SendDealByTicket(ticket,false)){ history_legacy_due=GetTickCount64()+10000; return true; }
      index++;
      return true;
     }
   if(index>=total) finished=true;
   return true;
  }

void HistoryWorkerStep()
  {
   if(ChartSymbol(history_parent)=="" || !LedgerHistoryRepair){ ChartClose(ChartID()); return; }
   if(history_lock==INVALID_HANDLE || !TerminalInfoInteger(TERMINAL_CONNECTED)) return;
   if(history_diagnostic!="")
     {
      string ignored;
      HistoryRequest("POST","diagnostic",history_diagnostic,ignored);
      history_diagnostic="";
      return;
     }
   static int discovery_index=0;
   if(GetTickCount64()<history_due)
     {
      if(discovery_index==0 && history_legacy && history_state=="" && GetTickCount64()>=history_legacy_due) HistoryLegacyCatchup();
      return;
     }
   history_legacy_selected=false;
   history_due=GetTickCount64()+500;
   string response; int status=0;
   if(history_pending!="")
     {
      if(!HistorySave()) return;
      status=HistoryRequest("POST","batch",history_pending,response);
      if(status==200 && ExtractJsonStringField(response,"batch_id")==ExtractJsonStringField(history_pending,"batch_id"))
        {
         history_pending=""; history_state=response; history_renew=GetTickCount64()+45000;
         if(ExtractJsonStringField(response,"state")=="SYNCED") history_due=GetTickCount64()+30000;
         HistorySave(); history_errors=0; return;
        }
      if(status==409)
        {
         if(HistoryRequest("GET","state","",response)==200)
           { history_pending=""; history_state=""; HistorySave(); }
        }
     }
   else if(history_state=="" || ExtractJsonStringField(history_state,"state")=="SYNCED")
     {
      datetime now=TimeTradeServer();
      const long earliest=946684800; // 2000-01-01, before MT5 broker history
      if(now<earliest || (LedgerWorkerFromSec!=0 && LedgerWorkerFromSec<earliest)
         || (LedgerWorkerUntilSec!=0 && LedgerWorkerUntilSec<earliest))
        { history_due=GetTickCount64()+30000; return; }
      datetime until=(datetime)(LedgerWorkerUntilSec>0 && LedgerWorkerUntilSec<now ? LedgerWorkerUntilSec : now);
      static int discovery_total=0;
      static long discovery_first=0,discovery_end=0;
      if(discovery_index==0)
        {
         if(!HistorySelect((datetime)LedgerWorkerFromSec,until)){ history_due=GetTickCount64()+10000; return; }
         discovery_total=HistoryDealsTotal();
         discovery_first=LedgerWorkerFromSec*1000;
         discovery_end=(long)until*1000;
         if(LedgerWorkerUntilSec>0 && until==LedgerWorkerUntilSec) discovery_end+=1000;
        }
      if(LedgerWorkerFromSec==0)
        {
         int stop=(int)MathMin(discovery_total,discovery_index+2048);
         for(;discovery_index<stop;discovery_index++)
           {
            ulong ticket=HistoryDealGetTicket(discovery_index);
            long stamp;
            if(ticket==0 || !HistoryDealGetInteger(ticket,DEAL_TIME_MSC,stamp) || stamp<earliest*1000)
              { discovery_index=0; history_due=GetTickCount64()+30000; return; }
            if(discovery_first==0 || stamp<discovery_first) discovery_first=stamp;
           }
         if(discovery_index<discovery_total) return;
        }
      long start=discovery_first,end=discovery_end;
      discovery_index=0;
      if(!HistoryPlausibleRange(start,end)){ history_due=GetTickCount64()+30000; return; }
      bool review=TimeLocal()>=history_review && history_state!="";
      string body=StringFormat("{\"available_from_msc\":%I64d,\"available_until_msc\":%I64d,\"lease\":%s,\"recheck\":%s,\"force_range\":%s}",start,end,history_lease==""?"null":"\""+history_lease+"\"",review?"true":"false",(LedgerWorkerFromSec>0 || LedgerWorkerUntilSec>0)?"true":"false");
      status=HistoryRequest("POST","handshake",body,response);
      if(status==200 && ExtractJsonLongField(response,"version")==1 && ExtractJsonStringField(response,"lease")!=""
         && HistoryPlausibleRange(ExtractJsonLongField(response,"available_from_msc"),ExtractJsonLongField(response,"available_until_msc")))
        {
         history_legacy=false;
         history_lease=ExtractJsonStringField(response,"lease"); history_state=response;
         history_renew=GetTickCount64()+45000; history_restart_scan=true;
         if(review) history_review=(long)TimeLocal()+86400;
         HistorySave(); history_errors=0;
         if(ExtractJsonStringField(response,"state")=="SYNCED") history_due=GetTickCount64()+30000;
         return;
        }
     }
   else if(GetTickCount64()>=history_renew)
     {
      long from=ExtractJsonLongField(history_state,"available_from_msc",-1);
      long until=ExtractJsonLongField(history_state,"available_until_msc",-1);
      string renew=StringFormat("{\"available_from_msc\":%I64d,\"available_until_msc\":%I64d,\"lease\":\"%s\"}",from,until,history_lease);
      status=HistoryRequest("POST","handshake",renew,response);
      if(status==200 && ExtractJsonStringField(response,"lease")==history_lease)
        { history_renew=GetTickCount64()+45000; history_errors=0; return; }
      history_state=""; history_restart_scan=true;
     }
   else if(HistoryPage()) return;
   if(status==404 && history_pending=="") history_legacy=true;
   history_errors++;
   if(history_lease!="" && (history_errors==1 || history_errors==8)
      && status!=409 && status!=403 && status!=404 && status!=401)
     {
      string phase=status==422?"ERROR":(history_errors>=8?"DEGRADED":"RETRYING");
      string reason=status==422?"INVALID_BATCH":(status==429?"SERVER_BACKPRESSURE":(status==0?"BROKER_READ_FAILED":"DELIVERY_RETRY"));
      history_diagnostic=StringFormat("{\"lease\":\"%s\",\"phase\":\"%s\",\"reason\":\"%s\"}",history_lease,phase,reason);
     }
   history_due=GetTickCount64()+(ulong)(MathMin(300000,1000*MathPow(2,MathMin(history_errors,8)))+MathRand()%1000);
   if(history_errors>=8 || status==404 || status==403) history_due=GetTickCount64()+300000;
  }
