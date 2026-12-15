package eventbus

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
)

// HandlerFunc processes one integration event for one subscription.
type HandlerFunc func(ctx context.Context, evt IntegrationEvent) error

// DecodeFunc turns a message body received from a broker back into the subscription's event type.
type DecodeFunc func(body []byte) (IntegrationEvent, error)

// Subscription is one named consumer of one topic. Every transport delivers each event once per subscription.
type Subscription struct {
	EventTypeName   string
	TopicName       string
	Name            string
	HandlerTypeName string
	Decode          DecodeFunc
	Handle          HandlerFunc

	delivered    atomic.Int64
	retried      atomic.Int64
	deadLettered atomic.Int64
}

// Subscriptions collects subscriptions while modules start, then freezes into an O(1) topic routing table.
type Subscriptions struct {
	mu      sync.Mutex
	all     []*Subscription
	byTopic map[string][]*Subscription
	frozen  bool
}

func NewSubscriptions() *Subscriptions {
	return &Subscriptions{}
}

// Subscribe registers a typed handler. The event type's name decides the topic.
func Subscribe[E IntegrationEvent](s *Subscriptions, name, handlerTypeName string, handle func(ctx context.Context, evt E) error) {
	var zero E
	s.add(&Subscription{
		EventTypeName:   zero.EventTypeName(),
		TopicName:       BuildTopicName(zero.EventTypeName()),
		Name:            name,
		HandlerTypeName: handlerTypeName,
		Decode: func(body []byte) (IntegrationEvent, error) {
			var evt E
			if err := json.Unmarshal(body, &evt); err != nil {
				return nil, err
			}
			return evt, nil
		},
		Handle: func(ctx context.Context, evt IntegrationEvent) error {
			typed, ok := evt.(E)
			if !ok {
				return fmt.Errorf("subscription %s expected %T, got %T", name, zero, evt)
			}
			return handle(ctx, typed)
		},
	})
}

func (s *Subscriptions) add(sub *Subscription) {
	if strings.TrimSpace(sub.Name) == "" {
		panic("subscription name must not be empty")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.frozen {
		panic(fmt.Sprintf("cannot add subscription %q after the event bus started", sub.Name))
	}
	for _, existing := range s.all {
		if strings.EqualFold(existing.Name, sub.Name) {
			panic(fmt.Sprintf("subscription %q is registered twice", sub.Name))
		}
	}
	s.all = append(s.all, sub)
}

// All freezes the table and returns every subscription, sorted by topic then name.
func (s *Subscriptions) All() []*Subscription {
	s.freeze()
	return s.all
}

// ForTopic returns the subscriptions of one topic.
func (s *Subscriptions) ForTopic(topic string) []*Subscription {
	s.freeze()
	return s.byTopic[topic]
}

// ByName finds a subscription by its name.
func (s *Subscriptions) ByName(name string) *Subscription {
	for _, sub := range s.All() {
		if sub.Name == name {
			return sub
		}
	}
	return nil
}

func (s *Subscriptions) freeze() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.frozen {
		return
	}
	sort.Slice(s.all, func(i, j int) bool {
		if s.all[i].TopicName != s.all[j].TopicName {
			return s.all[i].TopicName < s.all[j].TopicName
		}
		return s.all[i].Name < s.all[j].Name
	})
	s.byTopic = make(map[string][]*Subscription)
	for _, sub := range s.all {
		s.byTopic[sub.TopicName] = append(s.byTopic[sub.TopicName], sub)
	}
	s.frozen = true
}
