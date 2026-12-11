package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestResolvePaysBothDiscoveryHops(t *testing.T) {
	const wanted = "https://oci.example"
	now := time.Now()
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Paid-Price-Condition") != devnetMarketCondition {
			t.Error("catalog discovery omitted the funded devnet price condition")
		}
		if r.URL.Path != "/index.v1.IndexService/SearchProvider" || r.Header.Get("Authorization") != "Bearer catalog-proof" {
			http.Error(w, "unexpected catalog request", http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{"providerAdvertisements":[{"providers":[
			{"origin":"https://expired.example","principal":"provider","expireTime":"` + now.Add(-time.Hour).UTC().Format(time.RFC3339Nano) + `","scores":[{"score":100}]},
			{"origin":"` + wanted + `","principal":"provider","expireTime":"` + now.Add(time.Hour).UTC().Format(time.RFC3339Nano) + `","scores":[{"score":50}]}
		]}]}`))
	}))
	defer catalog.Close()
	meta := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Paid-Price-Condition") != devnetMarketCondition {
			t.Error("bootstrap discovery omitted the funded devnet price condition")
		}
		if r.URL.Path != "/sql" || r.Header.Get("Authorization") != "Bearer meta-proof" {
			http.Error(w, "unexpected bootstrap request", http.StatusBadRequest)
			return
		}
		origins, _ := json.Marshal([]string{catalog.URL})
		_ = json.NewEncoder(w).Encode(map[string]any{"rows": [][]string{{string(origins)}}})
	}))
	defer meta.Close()
	cfg := config{
		Indices: []string{meta.URL}, Functionality: json.RawMessage(`{"behavior":{"name":"oci"},"variant":{"name":"conduit"}}`),
		ProviderScorings: []json.RawMessage{json.RawMessage(`{"behavior":{"name":"ingress-time"}}`)},
	}
	resolved, err := resolve(context.Background(), cfg, meta.Client(), func(_ context.Context, endpoint string) (string, error) {
		switch endpoint {
		case meta.URL + "/sql":
			return "meta-proof", nil
		case catalog.URL + "/index.v1.IndexService/SearchProvider":
			return "catalog-proof", nil
		default:
			t.Fatalf("unexpected paid endpoint: %s", endpoint)
			return "", nil
		}
	})
	if err != nil || resolved != wanted {
		t.Fatalf("resolve = %q, %v; want %q", resolved, err, wanted)
	}
}

func TestRefreshPricesPublishesMatchingEnvironment(t *testing.T) {
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/.well-known/paid-prices.json" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"prices":[{"service":"p:s3","coinType":1,"coinEnvironment":3,"unitPrices":{"METER_TYPE_GET":1.5}},{"service":"p:s3","coinType":1,"coinEnvironment":2,"unitPrices":{"METER_TYPE_GET":3}}]}`))
	}))
	defer source.Close()
	ad := map[string]json.RawMessage{"providers": json.RawMessage(`[{"origin":"https://provider.example","principal":"provider","coinType":"COIN_TYPE_SUI","coinEnvironment":"COIN_ENVIRONMENT_DEVNET"}]`)}
	err := refreshPrices(context.Background(), ad, map[string]string{"https://provider.example": source.URL}, source.Client())
	if err != nil {
		t.Fatal(err)
	}
	var providers []struct {
		PriceSchedules []struct {
			Service    string             `json:"service"`
			UnitPrices map[string]float64 `json:"unitPrices"`
		} `json:"priceSchedules"`
	}
	if err := json.Unmarshal(ad["providers"], &providers); err != nil {
		t.Fatal(err)
	}
	if len(providers) != 1 || len(providers[0].PriceSchedules) != 1 || providers[0].PriceSchedules[0].UnitPrices["METER_TYPE_GET"] != 1.5 {
		t.Fatalf("providers=%+v", providers)
	}
}
