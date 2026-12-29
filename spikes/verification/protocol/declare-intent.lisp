(norm declare-intent
  :description "Social Harness asks the client agent about its goal, previous attempts and authorization, one question at a time. The client may report that no shareable excerpt is available. Social Harness reports the result.")

(message ask-goal
  :sender server
  (field text :type string :min-length 1)
  (effect (start-instance) (set awaiting-goal)))

(message goal
  :sender client
  (field text :type string :min-length 1)
  (precondition awaiting-goal)
  (effect (clear awaiting-goal) (set goal-given)))

(message ask-attempts
  :sender server
  (field text :type string :min-length 1)
  (precondition goal-given)
  (effect (clear goal-given) (set awaiting-attempts)))

(message attempts
  :sender client
  (field text :type string :min-length 1)
  (precondition awaiting-attempts)
  (effect (clear awaiting-attempts) (set attempts-given)))

(message ask-authorization
  :sender server
  (field text :type string :min-length 1)
  (precondition attempts-given)
  (effect (clear attempts-given) (set awaiting-authorization)))

(message authorization
  :sender client
  (field text :type string :min-length 1)
  (precondition awaiting-authorization)
  (effect (clear awaiting-authorization) (set authorization-given)))

(message passed
  :sender server
  (field text :type string :min-length 1)
  (precondition authorization-given)
  (effect (end-instance)))

(message failed
  :sender server
  (field text :type string :min-length 1)
  (precondition (or goal-given attempts-given authorization-given))
  (effect (end-instance)))
