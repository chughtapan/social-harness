(norm reschedule-meeting
  :description "The client names a confirmed meeting by its time and offers new times for it in one request-reschedule. The server confirms one offered time, which replaces the meeting's time, or rejects them all, which leaves the meeting as it was.")

(message request-reschedule
  :sender client
  (field slot :type string :format date-time)
  (field options :type list :min-items 1 :max-items 3 :format date-time)
  (effect
    (start-instance)
    (set offered ?options)))

(message confirm
  :sender server
  (field slot :type string :format date-time)
  (precondition (member ?slot offered))
  (effect
    (end-instance)))

(message reject-proposal
  :sender server
  (effect
    (end-instance)))
