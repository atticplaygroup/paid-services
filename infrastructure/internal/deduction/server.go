package deduction

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	balancebackend "github.com/atticplaygroup/paid-services/infrastructure/internal/balance"
	balancepkg "github.com/atticplaygroup/paid-services/infrastructure/internal/balance"
	metering "github.com/atticplaygroup/paid-services/infrastructure/internal/meter"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1/accountconnect"
	exchangepb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	utils "github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	datalogv3 "github.com/envoyproxy/go-control-plane/envoy/data/accesslog/v3"
	alsv3 "github.com/envoyproxy/go-control-plane/envoy/service/accesslog/v3"
	"github.com/redis/go-redis/v9"
)

type Server struct {
	alsv3.UnimplementedAccessLogServiceServer
	pb.UnimplementedDeductionServiceServer
	redisClient      redis.UniversalClient
	balanceStore     balancepkg.Store
	multiEnvironment bool

	// Meter feedback config
	feedbackEnabled   bool
	feedbackTTL       time.Duration
	outproxyAddr      string
	feedbackTransport http.RoundTripper

	// In-memory scheduled deductions
	mu       sync.Mutex
	schedule map[string]scheduledDeduction
}

type scheduledDeduction struct {
	userID              string
	feedbackServiceAddr string
	externalRequestID   string
	delay               time.Duration
	authorization       string
	coinType            exchangepb.CoinType
	coinEnvironment     exchangepb.CoinEnvironment
	priceCondition      string
}

func New(config Config) (*Server, error) {
	redisClient := redis.NewClient(&redis.Options{Addr: config.RedisAddress})
	balanceStore, err := balancebackend.NewStore(
		context.Background(),
		config.BalanceBackend,
		redisClient,
		config.ExchangeDatabaseURL,
	)
	if err != nil {
		return nil, err
	}
	balanceStore, err = balancebackend.DefaultExchangeEnvironment(balanceStore, config.BalanceBackend, config.MultiEnvironment, config.DefaultCoinType, config.DefaultCoinEnvironment)
	if err != nil {
		return nil, err
	}
	return &Server{
		redisClient:      redisClient,
		balanceStore:     balanceStore,
		multiEnvironment: config.MultiEnvironment,
		feedbackEnabled:  config.MeterFeedbackEnabled,
		feedbackTTL:      config.MeterFeedbackTTL(),
		outproxyAddr:     config.OutproxyAddress,
		schedule:         make(map[string]scheduledDeduction),
	}, nil
}

func (s *Server) StreamAccessLogs(stream alsv3.AccessLogService_StreamAccessLogsServer) error {
	for {
		msg, err := stream.Recv()
		if err == io.EOF {
			return stream.SendAndClose(&alsv3.StreamAccessLogsResponse{})
		}
		if err != nil {
			return err
		}
		s.handle(msg)
	}
}

func (s *Server) handle(msg *alsv3.StreamAccessLogsMessage) {
	switch entries := msg.GetLogEntries().(type) {
	case *alsv3.StreamAccessLogsMessage_HttpLogs:
		for _, e := range entries.HttpLogs.GetLogEntry() {
			principal := ""
			if id, ok := e.GetCommonProperties().GetCustomTags()["principal"]; ok {
				principal = id
			} else if headers := e.GetRequest().GetRequestHeaders(); headers != nil {
				principal = headers["x-user-id"]
			}
			if principal == "" {
				log.Printf("empty user key principal")
				continue
			}
			key, err := formatDPoPKey(e)
			if err != nil {
				log.Printf("format dpop key: %v", err)
				continue
			}
			// Preserve the external request ID supplied by the upstream outproxy.
			externalRequestID := ""
			if headers := e.GetRequest().GetRequestHeaders(); headers != nil {
				if id, ok := headers["x-external-request-id"]; ok {
					externalRequestID = id
				}
			}
			metadata := e.GetCommonProperties().GetMetadata().GetFilterMetadata()["envoy.filters.http.ext_authz"]
			coinValue := metadata.GetFields()["coin_type"].GetStringValue()
			environmentValue := metadata.GetFields()["coin_environment"].GetStringValue()
			if coinValue == "" {
				coinValue = e.GetCommonProperties().GetCustomTags()["paid_coin_type"]
			}
			if environmentValue == "" {
				environmentValue = e.GetCommonProperties().GetCustomTags()["paid_coin_environment"]
			}
			coin, _ := strconv.ParseInt(coinValue, 10, 32)
			environment, _ := strconv.ParseInt(environmentValue, 10, 32)
			// Bootstrap and unauthenticated routes have no selected environment.
			if s.multiEnvironment && (coin == 0 || environment == 0) {
				continue
			}
			if err := s.deduct(key, getDPoPEntryIO(e), principal, externalRequestID, exchangepb.CoinType(coin), exchangepb.CoinEnvironment(environment)); err != nil {
				log.Printf("deduct: %v", err)
				continue
			}
		}
	}
}

type entryIO struct {
	DurationMs    float64
	ReceivedBytes float64
	SentBytes     float64
}

func getDPoPEntryIO(e *datalogv3.HTTPAccessLogEntry) *entryIO {
	durationMs := float64(e.GetCommonProperties().GetDuration().AsDuration().Milliseconds())
	req := e.GetRequest()
	ingressBytes := float64(req.GetRequestHeadersBytes() + req.GetRequestBodyBytes())
	resp := e.GetResponse()
	egressBytes := float64(resp.GetResponseHeadersBytes() + resp.GetResponseBodyBytes())
	return &entryIO{
		DurationMs:    durationMs,
		ReceivedBytes: ingressBytes,
		SentBytes:     egressBytes,
	}
}

func formatDPoPKey(e *datalogv3.HTTPAccessLogEntry) (string, error) {
	c := e.GetCommonProperties()
	// A provider's route metadata can group arbitrary object paths under one
	// price schedule. This tag is supplied by Envoy, never a client header.
	if service := c.GetCustomTags()["meter_service"]; service != "" {
		return "p:" + service, nil
	}
	hostname := c.GetTlsProperties().GetTlsSniHostname()
	port := c.GetDownstreamLocalAddress().GetSocketAddress().GetPortValue()
	path := e.GetRequest().GetPath()
	if i := strings.IndexByte(path, '?'); i >= 0 {
		path = path[:i]
	}
	return fmt.Sprintf("p:%s:%d:%s", hostname, port, path), nil
}

func (s *Server) getPrice(ctx context.Context, serviceId string, field *pb.Usage_MeterType) (float64, error) {
	str, err := s.redisClient.HGet(ctx, serviceId, field.Enum().String()).Result()
	if err != nil {
		return 0, fmt.Errorf("parse %s price: %w", field, err)
	}
	return strconv.ParseFloat(str, 64)
}

func (s *Server) deduct(serviceId string, e *entryIO, principal string, externalRequestID string, coin exchangepb.CoinType, environment exchangepb.CoinEnvironment) error {
	ctx := context.Background()
	if !s.multiEnvironment {
		coin, environment = 0, 0
	}
	store, err := balancepkg.ForEnvironment(s.balanceStore, int32(coin), int32(environment))
	if err != nil {
		return err
	}
	if environment != 0 {
		serviceId = metering.PriceKey(serviceId, coin, environment)
	}
	durationUnitPrice, err := s.getPrice(ctx, serviceId, pb.Usage_METER_TYPE_DURATION_MS.Enum())
	if err != nil {
		return fmt.Errorf("duration price: %w", err)
	}
	ingressUnitPrice, err := s.getPrice(ctx, serviceId, pb.Usage_METER_TYPE_INGRESS_BYTES.Enum())
	if err != nil {
		return fmt.Errorf("ingress price: %w", err)
	}
	egressUnitPrice, err := s.getPrice(ctx, serviceId, pb.Usage_METER_TYPE_EGRESS_BYTES.Enum())
	if err != nil {
		return fmt.Errorf("egress price: %w", err)
	}
	durationPrice := int64(e.DurationMs*durationUnitPrice) * utils.INFLATION
	ingressPrice := int64(e.ReceivedBytes*ingressUnitPrice) * utils.INFLATION
	price := int64(e.DurationMs*durationUnitPrice+e.ReceivedBytes*ingressUnitPrice+e.SentBytes*egressUnitPrice) * utils.INFLATION
	// Preserve aggregate rounding and assign its remainder to the last component.
	egressPrice := price - durationPrice - ingressPrice

	if _, err := store.Deduct(ctx, principal, price); err != nil {
		if errors.Is(err, balancepkg.ErrNotFound) {
			return fmt.Errorf("account not found: %w", err)
		}
		return fmt.Errorf("deduct balance: %w", err)
	}

	// Store meter feedback if enabled and we have an external request id
	if s.feedbackEnabled && externalRequestID != "" {
		s.storeFeedback(ctx, externalRequestID, int32(pb.Usage_METER_TYPE_DURATION_MS), durationPrice, int32(coin), int32(environment))
		s.storeFeedback(ctx, externalRequestID, int32(pb.Usage_METER_TYPE_INGRESS_BYTES), ingressPrice, int32(coin), int32(environment))
		s.storeFeedback(ctx, externalRequestID, int32(pb.Usage_METER_TYPE_EGRESS_BYTES), egressPrice, int32(coin), int32(environment))
	}

	return nil
}

func (s *Server) storeFeedback(ctx context.Context, externalRequestID string, meterType int32, price int64, coin, environment int32) {
	key := fmt.Sprintf("feedback:%s", externalRequestID)
	field := strconv.Itoa(int(meterType))
	pipe := s.redisClient.Pipeline()
	pipe.HIncrBy(ctx, key, field, price)
	if environment != 0 {
		pipe.HSet(ctx, key, "coin_type", coin, "coin_environment", environment)
	}
	pipe.Expire(ctx, key, s.feedbackTTL)
	if _, err := pipe.Exec(ctx); err != nil {
		log.Printf("store feedback: %v", err)
	}
}

// ScheduleExternalDeduction implements the DeductionService RPC.
func (s *Server) ScheduleExternalDeduction(ctx context.Context, req *connect.Request[pb.ScheduleExternalDeductionRequest]) (*connect.Response[pb.ScheduleExternalDeductionResponse], error) {
	r := req.Msg
	sd := scheduledDeduction{
		userID:              r.GetUserId(),
		feedbackServiceAddr: r.GetFeedbackServiceAddress(),
		externalRequestID:   r.GetExternalRequestId(),
		delay:               time.Duration(r.DelaySeconds) * time.Second,
		authorization:       req.Header().Get("Authorization"),
		coinType:            r.GetCoinType(),
		coinEnvironment:     r.GetCoinEnvironment(),
		priceCondition:      r.GetPriceCondition(),
	}

	s.mu.Lock()
	s.schedule[r.ExternalRequestId] = sd
	s.mu.Unlock()

	go s.executeExternalDeduction(sd)

	return connect.NewResponse(&pb.ScheduleExternalDeductionResponse{}), nil
}

func (s *Server) executeExternalDeduction(sd scheduledDeduction) {
	defer func() {
		s.mu.Lock()
		if current, ok := s.schedule[sd.externalRequestID]; ok && current == sd {
			delete(s.schedule, sd.externalRequestID)
		}
		s.mu.Unlock()
	}()
	time.Sleep(sd.delay)

	httpClient := &http.Client{Timeout: 15 * time.Second}
	if s.feedbackTransport != nil {
		httpClient.Transport = s.feedbackTransport
	} else if sd.authorization != "" {
		// An authenticated browser request must never turn a later DNS lookup
		// into access to the user server's private network.
		httpClient.Transport = &http.Transport{DialContext: dialPublicFeedback}
	} else if s.outproxyAddr != "" {
		// Route through outproxy for the GetMeterFeedback call
		proxyURL, err := url.Parse(s.outproxyAddr)
		if err == nil {
			httpClient.Transport = &http.Transport{
				Proxy: http.ProxyURL(proxyURL),
			}
		}
	}
	client := accountconnect.NewAccountServiceClient(
		httpClient,
		sd.feedbackServiceAddr,
	)
	feedbackRequest := connect.NewRequest(&pb.GetMeterFeedbackRequest{
		ExternalRequestId: sd.externalRequestID,
	})
	if sd.authorization != "" {
		feedbackRequest.Header().Set("Authorization", sd.authorization)
	}
	if sd.priceCondition != "" {
		feedbackRequest.Header().Set(metering.PriceConditionHeader, sd.priceCondition)
	}
	resp, err := client.GetMeterFeedback(context.Background(), feedbackRequest)
	if err != nil {
		log.Printf("external deduction query feedback: %v", err)
		return
	}

	feedback := resp.Msg.Feedback
	if feedback == nil || feedback.TotalPrice <= 0 {
		return
	}
	if sd.coinEnvironment != 0 && (feedback.GetCoinType() != int32(sd.coinType) || feedback.GetCoinEnvironment() != int32(sd.coinEnvironment)) {
		log.Printf("external deduction feedback environment does not match admission")
		return
	}

	store, err := balancepkg.ForEnvironment(s.balanceStore, int32(sd.coinType), int32(sd.coinEnvironment))
	if err != nil {
		log.Printf("external deduction environment: %v", err)
		return
	}
	if _, err := store.Deduct(context.Background(), sd.userID, feedback.TotalPrice); err != nil {
		log.Printf("external deduction decr by: %v", err)
		return
	}

	// Recursive feedback: if this Deduction also has feedback enabled, propagate
	if s.feedbackEnabled {
		for meterTypeInt, price := range feedback.Details {
			s.storeFeedback(context.Background(), sd.externalRequestID, meterTypeInt, price, feedback.GetCoinType(), feedback.GetCoinEnvironment())
		}
	}
}

func dialPublicFeedback(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	if len(addresses) == 0 {
		return nil, errors.New("feedback host has no addresses")
	}
	for _, item := range addresses {
		if !publicFeedbackIP(item.IP) {
			return nil, errors.New("feedback host resolves to a private address")
		}
	}
	return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(addresses[0].IP.String(), port))
}

func publicFeedbackIP(ip net.IP) bool {
	if ip.IsUnspecified() || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		return !(v4[0] == 0 || v4[0] == 100 && v4[1]&0xc0 == 64 || v4[0] == 192 && v4[1] == 0 && v4[2] == 0 || v4[0] == 198 && (v4[1] == 18 || v4[1] == 19) || v4[0] >= 224)
	}
	return ip.To16() != nil
}
