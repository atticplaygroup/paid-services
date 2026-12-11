package server

import (
	"context"
	"fmt"
	"log"
	"sort"

	"connectrpc.com/connect"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/exchange"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/exchange/store"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	"github.com/block-vision/sui-go-sdk/signer"
)

type Server struct {
	pb.ExchangeServiceServer
	config           *exchange.Config
	store            *store.Store
	auth             exchange.Auth
	paymentClient    exchange.PaymentClient
	paymentClients   map[pb.CoinEnvironment]exchange.PaymentClient
	paymentAddresses map[pb.CoinEnvironment]string
}

func (s *Server) Ping(ctx context.Context, _ *connect.Request[pb.PingRequest]) (*connect.Response[pb.PingResponse], error) {
	return connect.NewResponse(&pb.PingResponse{
		Pong: "pong",
	}), nil
}

func (s *Server) ListPaymentMethods(
	ctx context.Context,
	req *connect.Request[pb.ListPaymentMethodsRequest],
) (*connect.Response[pb.ListPaymentMethodsResponse], error) {
	methods := make([]*pb.PaymentMethod, 0, len(s.paymentAddresses))
	for environment, address := range s.paymentAddresses {
		paymentEnvironment := map[pb.CoinEnvironment]pb.PaymentEnvironment{
			pb.CoinEnvironment_COIN_ENVIRONMENT_MAINNET:  pb.PaymentEnvironment_PAYMENT_ENVIRONMENT_MAINNET,
			pb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET:  pb.PaymentEnvironment_PAYMENT_ENVIRONMENT_TESTNET,
			pb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET:   pb.PaymentEnvironment_PAYMENT_ENVIRONMENT_DEVNET,
			pb.CoinEnvironment_COIN_ENVIRONMENT_LOCALNET: pb.PaymentEnvironment_PAYMENT_ENVIRONMENT_LOCALNET,
		}[environment]
		methods = append(methods, &pb.PaymentMethod{Coin: pb.PaymentCoin_PAYMENT_COIN_SUI, Environment: paymentEnvironment, Address: address})
	}
	sort.Slice(methods, func(i, j int) bool { return methods[i].Environment < methods[j].Environment })
	return connect.NewResponse(&pb.ListPaymentMethodsResponse{PaymentMethods: methods}), nil
}

func environmentForNetwork(network string) (pb.CoinEnvironment, error) {
	switch network {
	case "mainnet":
		return pb.CoinEnvironment_COIN_ENVIRONMENT_MAINNET, nil
	case "testnet":
		return pb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET, nil
	case "devnet":
		return pb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET, nil
	case "localnet":
		return pb.CoinEnvironment_COIN_ENVIRONMENT_LOCALNET, nil
	default:
		return 0, fmt.Errorf("unsupported Sui network %q", network)
	}
}

func (s *Server) clientForEnvironment(environment pb.CoinEnvironment) (exchange.PaymentClient, error) {
	environment = s.resolveEnvironment(environment)
	if len(s.paymentClients) == 0 && s.paymentClient != nil && environment == s.resolveEnvironment(0) {
		return s.paymentClient, nil
	}
	client := s.paymentClients[environment]
	if client == nil {
		return nil, fmt.Errorf("payment environment %s is not configured", environment)
	}
	return client, nil
}

func (s *Server) resolveEnvironment(environment pb.CoinEnvironment) pb.CoinEnvironment {
	if environment == pb.CoinEnvironment_COIN_ENVIRONMENT_UNSPECIFIED {
		if s.config != nil && s.config.TokenCoinEnvironment != 0 {
			return pb.CoinEnvironment(s.config.TokenCoinEnvironment)
		}
		return pb.CoinEnvironment_COIN_ENVIRONMENT_LOCALNET
	}
	return environment
}

func NewServer(config *exchange.Config, store *store.Store) (*Server, error) {
	paymentClient, err := exchange.NewSuiPaymentClient(config.SuiNetwork, &config.WalletSigner)
	if err != nil {
		log.Fatalf("initialize sui client: %v", err)
	}
	authentication, err := exchange.NewAuth(config)
	if err != nil {
		log.Fatalf("Cannot initialize auth: %v", err)
	}
	clients := make(map[pb.CoinEnvironment]exchange.PaymentClient)
	addresses := make(map[pb.CoinEnvironment]string)
	defaultEnvironment, err := environmentForNetwork(config.SuiNetwork)
	if err != nil {
		return nil, err
	}
	clients[defaultEnvironment] = paymentClient
	addresses[defaultEnvironment] = config.WalletSigner.Address
	for network, mnemonic := range config.SuiNetworkWallets {
		environment, err := environmentForNetwork(network)
		if err != nil {
			return nil, err
		}
		wallet, err := signer.NewSignertWithMnemonic(mnemonic)
		if err != nil {
			return nil, fmt.Errorf("wallet for %s: %w", network, err)
		}
		client, err := exchange.NewSuiPaymentClient(network, wallet)
		if err != nil {
			return nil, fmt.Errorf("payment client for %s: %w", network, err)
		}
		clients[environment] = client
		addresses[environment] = wallet.Address
	}
	return &Server{
		config:           config,
		store:            store,
		auth:             *authentication,
		paymentClient:    paymentClient,
		paymentClients:   clients,
		paymentAddresses: addresses,
	}, nil
}

func (s *Server) GetConfig() *exchange.Config {
	return s.config
}
