// A thin C interface around navtrace::Replay for WebAssembly. It does the same
// job as apps/navtrace_replay.cpp with arrays in place of CSV files: check each
// sensor row, hand it to the replay, and copy out what the replay reports.
// There is no estimator math here.
#include "navtrace/io.hpp"
#include <cmath>
#include <cstdint>
#include <limits>
#include <sstream>
#include <stdexcept>
#include <string>

namespace {
using namespace navtrace;

// One GPS row: 13 scalars, then the state (6) and covariance (36) from just
// before and just after the decision. src/engine/engine.ts reads this layout.
constexpr int kStateValues = kStateSize;
constexpr int kCovarianceValues = kStateSize * kStateSize;
constexpr int kGpsScalars = 13;
constexpr int kGpsColumns = kGpsScalars + 2 * (kStateValues + kCovarianceValues);

// Same numbers as SENSOR and GPS_STATUS in src/core/contract.ts.
enum SensorKind { kGyro = 0, kWheel = 1, kGps = 2 };
enum GpsStatus { kIgnored = 0, kAccepted = 1, kRejected = 2 };

std::string last_error;

Method method_from(int method) {
  if (method == 0) return Method::DeadReckoning;
  if (method == 1) return Method::Ekf;
  if (method == 2) return Method::GatedEkf;
  throw std::invalid_argument("method must be dr, ekf, or gated");
}

std::int64_t integer_timestamp(double value) {
  constexpr double kLargestExact = 9007199254740992.0;  // 2^53
  if (!(value >= 0.0 && value < kLargestExact) || value != std::floor(value)) {
    throw std::invalid_argument("invalid integer timestamp_us");
  }
  return static_cast<std::int64_t>(value);
}

// The same checks, in the same order, as navtrace::parse_event does on text.
SensorEvent make_event(double timestamp_us, int kind, double z1, double z2, double r11, double r12, double r22) {
  const std::int64_t timestamp = integer_timestamp(timestamp_us);
  for (const double value : {z1, z2, r11, r12, r22}) {
    if (!std::isfinite(value)) throw std::invalid_argument("invalid finite number: " + std::to_string(value));
  }
  SensorEvent event{timestamp, GyroMeasurement{0.0, 1.0}};
  if (kind == kGps) {
    GpsMeasurement gps;
    gps.position_m << z1, z2;
    gps.covariance_m2 << r11, r12, r12, r22;
    event.measurement = gps;
  } else {
    if (z2 != 0.0 || r12 != 0.0 || r22 != 0.0) throw std::invalid_argument("unused scalar CSV fields must be zero");
    if (kind == kGyro) event.measurement = GyroMeasurement{z1, r11};
    else if (kind == kWheel) event.measurement = WheelSpeedMeasurement{z1, r11};
    else throw std::invalid_argument("unknown sensor: " + std::to_string(kind));
  }
  if (!std::visit([](const auto& m) { return valid_measurement(m); }, event.measurement)) {
    throw std::invalid_argument("invalid measurement/covariance");
  }
  return event;
}

double* copy_state(const State& state, double* out) {
  for (int i = 0; i < kStateSize; ++i) *out++ = state(i);
  return out;
}
double* copy_covariance(const Covariance& p, double* out) {
  for (int row = 0; row < kStateSize; ++row) for (int col = 0; col < kStateSize; ++col) *out++ = p(row, col);
  return out;
}

double* copy_gps_row(const SensorEvent& event, const ReplayResult& result, double* out) {
  constexpr double kMissing = std::numeric_limits<double>::quiet_NaN();
  double* const end = out + kGpsColumns;
  *out++ = static_cast<double>(event.timestamp_us);
  if (!result.gps) {  // Dead reckoning ignores GPS, so there is nothing else to report.
    *out++ = kIgnored;
    while (out != end) *out++ = kMissing;
    return end;
  }
  const UpdateResult& update = result.update;
  const GpsEventDiagnostics& gps = *result.gps;
  const auto& measurement = std::get<GpsMeasurement>(event.measurement);
  *out++ = update.status == UpdateStatus::Accepted ? kAccepted : kRejected;
  *out++ = measurement.position_m(0);
  *out++ = measurement.position_m(1);
  *out++ = update.residual_m(0);
  *out++ = update.residual_m(1);
  *out++ = update.innovation_covariance_m2(0, 0);
  *out++ = update.innovation_covariance_m2(0, 1);
  *out++ = update.innovation_covariance_m2(1, 1);
  *out++ = update.nis;
  *out++ = update.threshold;
  *out++ = gps.since_accepted_us ? static_cast<double>(*gps.since_accepted_us) * 1e-6 : kMissing;
  *out++ = static_cast<double>(gps.rejection_duration_us) * 1e-6;
  out = copy_state(gps.predicted_state, out);
  out = copy_state(gps.posterior_state, out);
  out = copy_covariance(gps.predicted_covariance, out);
  return copy_covariance(gps.posterior_covariance, out);
}
}  // namespace

extern "C" {
int navtrace_gps_columns() { return kGpsColumns; }
const char* navtrace_error() { return last_error.c_str(); }

// Replays `count` rows. The caller owns every buffer:
//   states      count * 6
//   covariances count * 36, or null for dead reckoning
//   gps_rows    (number of GPS rows) * navtrace_gps_columns()
//   totals      accepted, rejected, ignored GPS
// Returns 0, or 1 with the reason in navtrace_error().
int navtrace_run(int method_number, const char* config_text, int count, const double* timestamp_us,
                 const std::uint8_t* kind, const double* z1, const double* z2, const double* r11,
                 const double* r12, const double* r22, double* states, double* covariances,
                 double* gps_rows, std::int32_t* totals) {
  try {
    last_error.clear();
    const Method method = method_from(method_number);
    std::istringstream config(config_text);
    const PriorConfig prior = read_config(config);
    Replay replay(prior.state, prior.covariance, prior.filter, method);
    if (count <= 0) throw std::runtime_error("empty sensor stream or read failure");
    for (int i = 0; i < count; ++i) {
      try {
        const SensorEvent event = make_event(timestamp_us[i], kind[i], z1[i], z2[i], r11[i], r12[i], r22[i]);
        const ReplayResult result = replay.process(event);
        if (!result.valid) throw std::invalid_argument(result.reason);
        states = copy_state(replay.state(), states);
        if (covariances != nullptr) covariances = copy_covariance(replay.covariance(), covariances);
        if (kind[i] == kGps) gps_rows = copy_gps_row(event, result, gps_rows);
      } catch (const std::exception& error) {
        // Number lines as the command-line tool does: line 1 is the CSV header.
        throw std::runtime_error("sensor line " + std::to_string(i + 2) + ": " + error.what());
      }
    }
    totals[0] = static_cast<std::int32_t>(replay.accepted_gps());
    totals[1] = static_cast<std::int32_t>(replay.rejected_gps());
    totals[2] = static_cast<std::int32_t>(replay.ignored_gps());
    return 0;
  } catch (const std::exception& error) {
    last_error = error.what();
    return 1;
  }
}
}
