package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/google/uuid"
)

// Publishing and discovery use the devnet account requested from Cashier.
const devnetMarketCondition = `{"coinType":1,"devnet":{"enabled":true,"priceConditions":[{"meterType":1,"useMarketPrice":true},{"meterType":2,"useMarketPrice":true},{"meterType":3,"useMarketPrice":true},{"meterType":4,"useMarketPrice":true},{"meterType":5,"useMarketPrice":true},{"meterType":6,"useMarketPrice":true},{"meterType":7,"useMarketPrice":true}]}}`

func paidJSON(ctx context.Context, client *http.Client, token func(context.Context, string) (string, error), endpoint string, input, output any) error {
	body, err := json.Marshal(input)
	if err != nil {
		return err
	}
	access, err := token(ctx, endpoint)
	if err != nil {
		return err
	}
	if access == "" {
		return fmt.Errorf("cashier returned no access token")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+access)
	request.Header.Set("X-Paid-Price-Condition", devnetMarketCondition)
	request.Header.Set("X-Request-Id", uuid.NewString())
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("%s returned %s", endpoint, response.Status)
	}
	return json.NewDecoder(io.LimitReader(response.Body, 8<<20)).Decode(output)
}

func resolve(ctx context.Context, cfg config, client *http.Client, token func(context.Context, string) (string, error)) (string, error) {
	if len(cfg.Indices) == 0 || len(cfg.Functionality) == 0 || len(cfg.ProviderScorings) == 0 {
		return "", fmt.Errorf("resolution requires bootstrap indices, a functionality and scoring rules")
	}
	digest := sha256.Sum256([]byte("paid.provider-index.connect"))
	contract := hex.EncodeToString(digest[:])
	metaQuery := map[string]any{
		"sql": `SELECT origins FROM index_advertisements
			WHERE functionality_behavior_id = ? AND index_behavior_id = ?
			AND index_behavior_version = ? AND expire_time > CURRENT_TIMESTAMP(6)
			ORDER BY score DESC, id LIMIT 100`,
		"parameters": []string{contract, contract, "1"},
	}
	serviceQuery := map[string]any{
		"functionality":    cfg.Functionality,
		"providerScorings": cfg.ProviderScorings,
		"limit":            "100",
	}
	var problems []error
	seen := make(map[string]bool)
	for _, bootstrap := range cfg.Indices {
		if !validOrigin(bootstrap) {
			return "", fmt.Errorf("invalid bootstrap origin %q", bootstrap)
		}
		var meta struct {
			Rows [][]string `json:"rows"`
		}
		if err := paidJSON(ctx, client, token, bootstrap+"/sql", metaQuery, &meta); err != nil {
			problems = append(problems, err)
			continue
		}
		for _, row := range meta.Rows {
			if len(row) != 1 {
				continue
			}
			var origins []string
			if err := json.Unmarshal([]byte(row[0]), &origins); err != nil {
				continue
			}
			for _, origin := range origins {
				if !validOrigin(origin) || seen[origin] {
					continue
				}
				seen[origin] = true
				origin, err := resolveFromCatalog(ctx, client, token, origin, serviceQuery)
				if err == nil {
					return origin, nil
				}
				problems = append(problems, err)
			}
		}
	}
	return "", errors.Join(append([]error{fmt.Errorf("no available provider for the requested functionality")}, problems...)...)
}

func resolveFromCatalog(ctx context.Context, client *http.Client, token func(context.Context, string) (string, error), origin string, query any) (string, error) {
	var result struct {
		Advertisements []struct {
			Providers []struct {
				Origin    string    `json:"origin"`
				Principal string    `json:"principal"`
				Expiry    time.Time `json:"expireTime"`
				Scores    []struct {
					Score float64 `json:"score"`
				} `json:"scores"`
			} `json:"providers"`
		} `json:"providerAdvertisements"`
	}
	path := "/index.v1.IndexService/SearchProvider"
	if err := paidJSON(ctx, client, token, origin+path, query, &result); err != nil {
		return "", err
	}
	var bestOrigin string
	var bestScore float64
	now := time.Now()
	for _, advertisement := range result.Advertisements {
		for _, provider := range advertisement.Providers {
			if provider.Principal == "" || !provider.Expiry.After(now) || !validOrigin(provider.Origin) || len(provider.Scores) == 0 {
				continue
			}
			var sum float64
			for _, score := range provider.Scores {
				sum += score.Score
			}
			score := sum / float64(len(provider.Scores))
			if bestOrigin == "" || score > bestScore || (score == bestScore && provider.Origin < bestOrigin) {
				bestOrigin, bestScore = provider.Origin, score
			}
		}
	}
	if bestOrigin == "" {
		return "", fmt.Errorf("%s returned no eligible provider", origin)
	}
	return bestOrigin, nil
}
