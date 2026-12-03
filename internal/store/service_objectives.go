package store

import (
	"encoding/json"
	"math"
)

type serviceErrorBudget struct {
	EligibleSeconds  float64 `json:"eligibleSeconds"`
	AllowedSeconds   float64 `json:"allowedSeconds"`
	SpentSeconds     float64 `json:"spentSeconds"`
	RemainingSeconds float64 `json:"remainingSeconds"`
	UnknownSeconds   float64 `json:"unknownSeconds"`
	Availability     string  `json:"availabilityState"`
	Coverage         string  `json:"coverageState"`
}

func addServiceObjectives(report json.RawMessage, service ServiceCatalogEntry) (json.RawMessage, error) {
	var times struct {
		AvailableSeconds   float64
		UnavailableSeconds float64
		MissingSeconds     float64
	}
	if err := json.Unmarshal(report, &times); err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(report, &fields); err != nil {
		return nil, err
	}
	observed := times.AvailableSeconds + times.UnavailableSeconds
	eligible := observed + times.MissingSeconds
	allowed := eligible * (100 - service.Objectives.AvailabilityPercent) / 100
	budget := serviceErrorBudget{
		EligibleSeconds:  eligible,
		AllowedSeconds:   allowed,
		SpentSeconds:     times.UnavailableSeconds,
		RemainingSeconds: allowed - times.UnavailableSeconds,
		UnknownSeconds:   times.MissingSeconds,
		Availability:     "no_data",
		Coverage:         "no_data",
	}
	if eligible > 0 {
		budget.Coverage = "met"
		if 100*observed/eligible < service.Objectives.CoveragePercent {
			budget.Coverage = "missed"
		}
		switch {
		case budget.RemainingSeconds < -1e-9:
			budget.Availability = "missed"
		case budget.Coverage == "missed" || budget.RemainingSeconds+1e-9 < budget.UnknownSeconds:
			budget.Availability = "insufficient_coverage"
		default:
			budget.Availability = "met"
		}
	}
	budget.RemainingSeconds = math.Round(budget.RemainingSeconds*1e6) / 1e6
	data, err := json.Marshal(service)
	if err != nil {
		return nil, err
	}
	fields["catalogService"] = data
	data, err = json.Marshal(budget)
	if err != nil {
		return nil, err
	}
	fields["errorBudget"] = data
	return json.Marshal(fields)
}
