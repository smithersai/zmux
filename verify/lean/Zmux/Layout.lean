/-!
Model of `LayoutNode` in `src/mux/layout.zig`. Ids are natural numbers. Ratios,
allocation failure and pointer identity are outside the model.
`verify/oracle/check_layout.py` compares these definitions with the Zig code.
-/
namespace Zmux.Layout

inductive Tree where
  | leaf (pane : Nat)
  | split (id axis : Nat) (first second : Tree)
  deriving DecidableEq

inductive Removal where
  | notFound
  | selfIsTarget
  | removed (tree : Tree)
  deriving DecidableEq

namespace Tree

/-- Panes in display order. -/
def leaves : Tree → List Nat
  | leaf p => [p]
  | split _ _ f s => f.leaves ++ s.leaves

/-- Split ids and axes in preorder. -/
def splits : Tree → List (Nat × Nat)
  | leaf _ => []
  | split i a f s => (i, a) :: (f.splits ++ s.splits)

/-- `replaceLeafWithSplit`, where `none` is the `false` result. -/
def replace (target axis pane id : Nat) : Tree → Option Tree
  | leaf p => if p = target then some (split id axis (leaf p) (leaf pane)) else none
  | split i a f s =>
    match f.replace target axis pane id with
    | some f' => some (split i a f' s)
    | none => (s.replace target axis pane id).map (split i a f)

/-- `removeLeafInternal`. -/
def remove (x : Nat) : Tree → Removal
  | leaf p => if p = x then .selfIsTarget else .notFound
  | split i a f s =>
    match f.remove x with
    | .selfIsTarget => .removed s
    | .removed f' => .removed (split i a f' s)
    | .notFound =>
      match s.remove x with
      | .selfIsTarget => .removed f
      | .removed s' => .removed (split i a f s')
      | .notFound => .notFound

/-- Removal deletes one pane, keeps the others in order and invents no split. -/
theorem remove_spec (x : Nat) (t : Tree) :
    match t.remove x with
    | .notFound => x ∉ t.leaves
    | .selfIsTarget => t = .leaf x
    | .removed t' => t'.leaves = t.leaves.erase x ∧ t'.splits.Sublist t.splits ∧ x ∈ t.leaves := by
  induction t with
  | leaf p =>
    by_cases h : p = x
    · simp [remove, h]
    · simp [remove, h, leaves, Ne.symm h]
  | split i a f s hf hs =>
    cases hrf : f.remove x with
    | selfIsTarget => simp only [hrf] at hf; subst hf; simp [remove, leaves, splits]
    | removed f' =>
      simp only [hrf] at hf
      simp [remove, hrf, leaves, splits, hf, List.erase_append_left _ hf.2.2]
    | notFound =>
      simp only [hrf] at hf
      cases hrs : s.remove x with
      | selfIsTarget =>
        simp only [hrs] at hs; subst hs
        simp [remove, hrf, leaves, splits, List.erase_append_right _ hf]
      | removed s' =>
        simp only [hrs] at hs
        simp [remove, hrf, hrs, leaves, splits, hs, List.erase_append_right _ hf]
      | notFound => simp only [hrs] at hs; simp [remove, hrf, hrs, leaves, hf, hs]

theorem remove_absent {x : Nat} {t : Tree} (h : x ∉ t.leaves) : t.remove x = .notFound := by
  have spec := remove_spec x t
  cases hr : t.remove x with
  | notFound => rfl
  | selfIsTarget => simp only [hr] at spec; subst spec; simp [leaves] at h
  | removed => simp only [hr] at spec; exact absurd spec.2.2 h

/-- A split adds exactly one pane and one split record. -/
theorem replace_spec {target axis pane id : Nat} {t t' : Tree}
    (h : t.replace target axis pane id = some t') :
    t'.leaves.Perm (pane :: t.leaves) ∧ t'.splits.Perm ((id, axis) :: t.splits) := by
  induction t generalizing t' with
  | leaf p =>
    simp only [replace] at h
    split at h
    · cases h; exact ⟨List.Perm.swap _ _ _, .refl _⟩
    · contradiction
  | split i a f s hf hs =>
    cases hrf : f.replace target axis pane id with
    | some f' =>
      simp only [replace, hrf, Option.some.injEq] at h; subst h
      obtain ⟨hl, hi⟩ := hf hrf
      exact ⟨hl.append_right _, ((hi.append_right _).cons _).trans (.swap _ _ _)⟩
    | none =>
      simp only [replace, hrf, Option.map_eq_some_iff] at h
      obtain ⟨s', hrs, rfl⟩ := h
      obtain ⟨hl, hi⟩ := hs hrs
      exact ⟨(hl.append_left _).trans List.perm_middle,
        (((hi.append_left _).trans List.perm_middle).cons _).trans (.swap _ _ _)⟩

/-- Closing a freshly split pane restores the exact previous tree. -/
theorem replace_then_remove {target axis pane id : Nat} {t t' : Tree}
    (fresh : pane ∉ t.leaves) (h : t.replace target axis pane id = some t') :
    t'.remove pane = .removed t := by
  induction t generalizing t' with
  | leaf p =>
    have hp : p ≠ pane := by simpa [leaves, eq_comm] using fresh
    simp only [replace] at h
    split at h
    · cases h; simp [remove, hp]
    · contradiction
  | split i a f s hf hs =>
    simp only [leaves, List.mem_append, not_or] at fresh
    cases hrf : f.replace target axis pane id with
    | some f' =>
      simp only [replace, hrf, Option.some.injEq] at h; subst h
      simp [remove, hf fresh.1 hrf]
    | none =>
      simp only [replace, hrf, Option.map_eq_some_iff] at h
      obtain ⟨s', hrs, rfl⟩ := h
      simp [remove, remove_absent fresh.1, hs fresh.2 hrs]

end Tree

open Tree

/-- Trees reachable from a new window when every split uses fresh ids. -/
inductive Reachable : Tree → Prop where
  | init (pane : Nat) : Reachable (.leaf pane)
  | split {t t' : Tree} {target axis pane id : Nat} : Reachable t → pane ∉ t.leaves →
      id ∉ t.splits.map (·.1) → t.replace target axis pane id = some t' → Reachable t'
  | remove {t t' : Tree} {pane : Nat} : Reachable t → t.remove pane = .removed t' → Reachable t'

/-- Pane ids and split ids stay unique over every finite operation sequence. -/
theorem reachable_unique {t : Tree} (h : Reachable t) :
    t.leaves.Nodup ∧ (t.splits.map (·.1)).Nodup := by
  induction h with
  | init => simp [leaves, splits]
  | split _ hp hi hr ih =>
    obtain ⟨hl, hs⟩ := replace_spec hr
    exact ⟨hl.nodup_iff.2 (List.nodup_cons.2 ⟨hp, ih.1⟩),
      (hs.map (·.1)).nodup_iff.2 (List.nodup_cons.2 ⟨hi, ih.2⟩)⟩
  | @remove t _ pane _ hr ih =>
    have spec := remove_spec pane t
    simp only [hr] at spec
    exact ⟨spec.1 ▸ ih.1.sublist List.erase_sublist, ih.2.sublist (spec.2.1.map _)⟩

/-- Invalid transition: reusing a live pane id is accepted by `replace` but unreachable. -/
theorem reused_pane_counterexample :
    (leaf 0).replace 0 0 0 1 = some (split 1 0 (leaf 0) (leaf 0)) ∧
      ¬ Reachable (split 1 0 (leaf 0) (leaf 0)) :=
  ⟨rfl, fun h => absurd (reachable_unique h).1 (by decide)⟩

end Zmux.Layout
