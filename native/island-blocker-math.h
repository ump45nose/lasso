#pragma once

#include <algorithm>
#include <cmath>

struct BlockerTarget {
  bool physicalNotch;
  double slotLeft;
  double slotRight;
  double slotWidth;
  double leftMenuRightX;
};

inline double blockerCalibProbeWidth(const BlockerTarget& target, double measuredPad) {
  // A small probe could fit between the notch and the last icon on its right.
  return target.physicalNotch ? std::max(16.0, target.slotWidth - measuredPad) : 16.0;
}

inline double blockerCalibSearchHi(double screenWidth) {
  return std::max({220.0, screenWidth * 1.5, 2400.0});
}

struct BlockerCalibCandidate {
  double score;
  bool pushLeft;
  bool earlyStop;
  bool leftOfRightEdge;
};

inline BlockerCalibCandidate evaluateBlockerCalibCandidate(const BlockerTarget& target, double rightEdge) {
  double overshoot = rightEdge - target.slotRight;
  if (target.physicalNotch) {
    bool onLeft = rightEdge <= target.slotRight + 6.0;
    return {std::abs(overshoot) + (onLeft ? 0.0 : 2000.0), overshoot > 0.0,
            onLeft && target.slotRight - rightEdge <= 10.0, onLeft};
  }
  double center = (target.slotLeft + target.slotRight) * 0.5;
  double distFromCenter = std::abs((rightEdge - target.slotWidth * 0.5) - center);
  double estimatedLeft = rightEdge - target.slotWidth;
  double menuLimit = target.leftMenuRightX + 8.0;
  double leftPenalty = estimatedLeft < menuLimit ? 500.0 + (menuLimit - estimatedLeft) * 4.0 : 0.0;
  return {distFromCenter + leftPenalty, overshoot > 0.0 && leftPenalty == 0.0,
          distFromCenter <= 6.0 && leftPenalty == 0.0, overshoot < -2.0};
}

// Larger Preferred Positions move the item left. Invalid offscreen frames bound
// the search from above but must never become the winning position.
struct BlockerCalibSearch {
  double lo = 20.0;
  double hi;
  int step = 1;
  double bestPos = 0.0;
  double bestScore = 1e9;
  bool sawLeftOfRightEdge = false;

  explicit BlockerCalibSearch(double screenWidth) : hi(blockerCalibSearchHi(screenWidth)) {}

  double midpoint() const {
    double mid = (lo + hi) * 0.5;
    return hi - lo < 4.0 ? mid : std::round(mid);
  }

  bool advance(const BlockerTarget& target, double rightEdge, bool valid) {
    double mid = midpoint();
    bool pushLeft = false;
    if (valid) {
      auto candidate = evaluateBlockerCalibCandidate(target, rightEdge);
      sawLeftOfRightEdge |= candidate.leftOfRightEdge;
      if (candidate.score < bestScore - 0.5 || (std::abs(candidate.score - bestScore) <= 0.5 && mid < bestPos)) {
        bestScore = candidate.score;
        bestPos = mid;
      }
      if (candidate.earlyStop) return false;
      pushLeft = candidate.pushLeft;
    }
    if (step >= 16 || hi - lo < 0.25) return false;
    if (pushLeft) lo = mid;
    else hi = mid;
    ++step;
    return true;
  }
};

struct BlockerFinalize {
  bool enterSentinel;
  double desiredSlotW;
};

inline BlockerFinalize decideBlockerFinalize(const BlockerTarget& target, double rightEdge, bool sawLeftOfRightEdge) {
  if (!target.physicalNotch) {
    return {!sawLeftOfRightEdge && rightEdge >= target.slotRight + 4.0, target.slotWidth};
  }
  if (rightEdge > target.slotRight + 6.0 || target.slotRight - rightEdge > 36.0 ||
      rightEdge <= target.slotLeft + 16.0) {
    return {true, 0.0};
  }
  return {false, std::clamp(rightEdge - target.slotLeft, 16.0, target.slotWidth)};
}

inline bool blockerSettledOutsideNotchZone(const BlockerTarget& target, double settledRightEdge) {
  return target.physicalNotch && decideBlockerFinalize(target, settledRightEdge, true).enterSentinel;
}

inline bool activeBlockerNeedsRecalib(const BlockerTarget& target, double rightEdge, double midRelX,
                                     double settledAnchorRelX) {
  if (!target.physicalNotch) return std::abs(midRelX - settledAnchorRelX) > 96.0;
  return rightEdge > target.slotRight + 8.0 || target.slotRight - rightEdge > 36.0;
}
