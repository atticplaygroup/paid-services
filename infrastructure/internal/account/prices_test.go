package account

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPriceDiscoveryReturnsEnvironmentSchedules(t *testing.T) {
	server, redis := setupFaucetTest(t)
	redis.HSet("p:s3:1:3", "METER_TYPE_EGRESS_BYTES", "1.5")
	redis.HSet("p:s3:1:2", "METER_TYPE_EGRESS_BYTES", "2")
	redis.HSet("p:legacy", "METER_TYPE_EGRESS_BYTES", "99")
	response := httptest.NewRecorder()
	server.PriceDiscovery(response, httptest.NewRequest(http.MethodGet, PriceDiscoveryPath, nil))
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d", response.Code)
	}
	var result struct {
		Prices []PriceRecord `json:"prices"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Prices) != 2 || result.Prices[0].CoinEnvironment != 2 || result.Prices[1].CoinEnvironment != 3 || result.Prices[1].UnitPrices["METER_TYPE_EGRESS_BYTES"] != 1.5 {
		t.Fatalf("prices=%+v", result.Prices)
	}
	redis.HSet("p:s3:1:3", "METER_TYPE_EGRESS_BYTES", "NaN")
	response = httptest.NewRecorder()
	server.PriceDiscovery(response, httptest.NewRequest(http.MethodGet, PriceDiscoveryPath, nil))
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("invalid price status=%d", response.Code)
	}
}
