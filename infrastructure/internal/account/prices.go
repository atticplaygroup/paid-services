package account

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"

	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
)

const PriceDiscoveryPath = "/.well-known/paid-prices.json"

type PriceRecord struct {
	Service         string             `json:"service"`
	CoinType        int32              `json:"coinType"`
	CoinEnvironment int32              `json:"coinEnvironment"`
	UnitPrices      map[string]float64 `json:"unitPrices"`
}

// PriceDiscovery exposes only configured environment-specific price hashes.
func (s *Server) PriceDiscovery(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var cursor uint64
	seen := map[string]bool{}
	records := make([]PriceRecord, 0)
	for {
		keys, next, err := s.redisClient.Scan(ctx, cursor, "p:*", 100).Result()
		if err != nil {
			http.Error(w, "prices unavailable", http.StatusServiceUnavailable)
			return
		}
		for _, key := range keys {
			if seen[key] {
				continue
			}
			seen[key] = true
			last := strings.LastIndexByte(key, ':')
			if last < 0 {
				continue
			}
			previous := strings.LastIndexByte(key[:last], ':')
			if previous < 2 {
				continue
			}
			coin, err1 := strconv.ParseInt(key[previous+1:last], 10, 32)
			environment, err2 := strconv.ParseInt(key[last+1:], 10, 32)
			if err1 != nil || err2 != nil || coin != 1 || environment < 1 || environment > 4 {
				continue
			}
			fields, err := s.redisClient.HGetAll(ctx, key).Result()
			if err != nil {
				http.Error(w, "prices unavailable", http.StatusServiceUnavailable)
				return
			}
			if len(fields) == 0 {
				continue
			}
			record := PriceRecord{Service: key[:previous], CoinType: int32(coin), CoinEnvironment: int32(environment), UnitPrices: map[string]float64{}}
			for name, raw := range fields {
				kind, ok := pb.Usage_MeterType_value[name]
				value, err := strconv.ParseFloat(raw, 64)
				if !ok || kind == 0 || err != nil || value < 0 || math.IsNaN(value) || math.IsInf(value, 0) {
					http.Error(w, "invalid price schedule", http.StatusServiceUnavailable)
					return
				}
				record.UnitPrices[name] = value
			}
			records = append(records, record)
		}
		cursor = next
		if cursor == 0 {
			break
		}
	}
	sort.Slice(records, func(i, j int) bool {
		a, b := records[i], records[j]
		return fmt.Sprintf("%s:%d:%d", a.Service, a.CoinType, a.CoinEnvironment) < fmt.Sprintf("%s:%d:%d", b.Service, b.CoinType, b.CoinEnvironment)
	})
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	_ = json.NewEncoder(w).Encode(struct {
		Prices []PriceRecord `json:"prices"`
	}{records})
}
