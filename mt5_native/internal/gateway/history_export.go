package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"time"
)

const historyExportPath = "/api/v1/internal/mt5-monitor/history-export"
const historyExportMaxBytes = 2 << 20

// exportHistory serves an operator-requested UTC day from the current read-only
// transport. Its result has a separate scope and cannot advance history coverage.
func (w *Supervisor) exportHistory(ctx context.Context, target assignment, transport session) {
	current, ok := w.desired()
	sample := w.brokerReport.Load()
	if !ok || current.identity != target.identity || !current.HistoryExportRequested ||
		!exportableObservation(sample) {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	permit := func() string {
		return signPermit(w.cfg.key, w.cfg.Installation, "history-export", target.identity, target.CredentialClaim, time.Now())
	}
	reply, err := w.backend.request(ctx, http.MethodGet, historyExportPath, permit(), nil, http.StatusOK, 1024)
	var job struct {
		ID    string `json:"job"`
		From  int64  `json:"from"`
		Until int64  `json:"until"`
	}
	if err != nil || json.Unmarshal(reply, &job) != nil || !uuidPattern.MatchString(job.ID) ||
		job.From <= 0 || job.From%86400 != 0 || job.Until-job.From != 86400 {
		return
	}
	select {
	case w.history <- struct{}{}:
	case <-ctx.Done():
		return
	}
	page, err := CaptureHistory(ctx, transport, time.Unix(job.From, 0), time.Unix(job.Until, 0))
	<-w.history
	current, ok = w.desired()
	latest := w.brokerReport.Load()
	if err != nil || len(page.Deals) > 16000 || !ok || current.identity != target.identity ||
		!exportableObservation(latest) || latest.Currency != sample.Currency {
		return
	}
	deals := make([]object, 0, len(page.Deals))
	for _, deal := range page.Deals {
		if !inWindow(deal.Time, page) {
			continue // The wire accepts a record exactly on the right boundary.
		}
		row := object{
			"ticket": strconv.FormatInt(deal.Ticket, 10), "order": strconv.FormatInt(deal.Order, 10),
			"position": strconv.FormatInt(deal.Position, 10), "time_msc": deal.Time.UnixMilli(),
			"symbol": deal.Symbol, "type": deal.Type, "entry": deal.Entry, "reason": deal.Reason,
		}
		if fields(row, 324, map[string]float64{
			"volume": deal.Volume, "price": deal.Price, "profit": deal.Profit, "commission": deal.Commission,
			"swap": deal.Swap, "fee": deal.Fee,
		}) != nil {
			return
		}
		deals = append(deals, row)
	}
	body, err := json.Marshal(object{"job": job.ID, "currency": sample.Currency, "deals": deals})
	if err != nil || len(body) > historyExportMaxBytes {
		return
	}
	_, _ = w.backend.request(ctx, http.MethodPost, historyExportPath, permit(), body, http.StatusNoContent, 0)
}

func exportableObservation(sample *sessionObservation) bool {
	return sample != nil && sample.IdentityConsistent && sample.InvestorMarker &&
		time.Since(time.UnixMilli(sample.ObservedAtMS)) < 25*time.Second
}
